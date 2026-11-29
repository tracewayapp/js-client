package com.tracewayapp.reactnative

import android.graphics.Bitmap
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.LayerDrawable
import android.os.Build
import android.text.Layout
import android.text.TextPaint
import android.text.style.MetricAffectingSpan
import android.view.View
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.ScrollView
import com.facebook.drawee.drawable.ArrayDrawable
import com.facebook.drawee.drawable.ForwardingDrawable
import com.facebook.drawee.drawable.OrientedDrawable
import com.facebook.drawee.drawable.RoundedBitmapDrawable
import com.facebook.drawee.generic.GenericDraweeHierarchy
import com.facebook.drawee.view.DraweeView
import com.facebook.react.uimanager.BackgroundStyleApplicator
import com.facebook.react.uimanager.LengthPercentage
import com.facebook.react.uimanager.LengthPercentageType
import com.facebook.react.uimanager.ReactOverflowView
import com.facebook.react.uimanager.style.BorderRadiusProp
import com.facebook.react.uimanager.style.LogicalEdge
import com.tracewayapp.traceway.TracewayBoxStyle
import com.tracewayapp.traceway.TracewayMaskMode
import com.tracewayapp.traceway.TracewaySpanStyle
import com.tracewayapp.traceway.TracewayTextLayout
import com.tracewayapp.traceway.TracewayViewDescriber
import java.lang.reflect.Method
import java.util.WeakHashMap

/**
 * Tells the Traceway Android SDK's wireframe recorder what React Native's
 * views show, where the recorder cannot read it from the view itself:
 *
 * - **Boxes.** React Native paints backgrounds, borders and rounded corners
 *   with a drawable of its own and clips `overflow: hidden` in its own
 *   draw pass. [box] reads them through `BackgroundStyleApplicator`, the
 *   public getters behind every React Native view since 0.76, and the
 *   view's `overflow`.
 * - **Images.** `<Image>` is a Fresco drawee view: [bitmap] takes the
 *   decoded bitmap out of its drawable hierarchy, and where Fresco's scale
 *   type draws it.
 * - **Text.** `<Text>` is a `TextView` the recorder reads itself, but its
 *   bold and italic are a span of React Native's ([spanStyle]). With the
 *   `enablePreparedTextLayout` feature flag (0.80 and later) it is a view
 *   that draws a layout itself ([textLayout]).
 * - **Masks.** `nativeID="traceway-mask"` and `"traceway-blank"` ([mask]).
 *   `testID` with the same values needs nothing here: React Native sets it
 *   as the view's tag, which the SDK reads.
 *
 * The module is compiled in the app, against the app's React Native, so
 * only what is public in every version from 0.76 on is used as a type:
 * what one version lacks or keeps internal is looked up by name once, and
 * that answer is null where it is not there. The recorder then reads the
 * view by its own rules. Called on the main thread while a frame is
 * captured.
 */
class ReactNativeViewDescriber : TracewayViewDescriber {

    // ---- masks ------------------------------------------------------------------

    /**
     * A view with a `nativeID` is one React Native never flattens: it holds
     * its children as Android children, so the mask covers them. (A `<View>`
     * with only a `testID` exists, but its children are mounted beside it.)
     */
    override fun mask(view: View): TracewayMaskMode? = when (view.getTag(com.facebook.react.R.id.view_tag_native_id)) {
        NATIVE_ID_BLUR -> TracewayMaskMode.blur()
        NATIVE_ID_BLANK -> BLANK
        else -> null
    }

    // ---- text -------------------------------------------------------------------

    /** How to read `PreparedLayoutTextView`, whose classes are internal to React Native. */
    private class PreparedText(val view: Class<*>, val prepared: Method, val layout: Method, val verticalOffset: Method)

    private var preparedText: PreparedText? = null
    private var preparedTextLooked = false

    override fun textLayout(view: View): TracewayTextLayout? {
        if (!preparedTextLooked) {
            preparedTextLooked = true
            preparedText = try {
                val cls = Class.forName("com.facebook.react.views.text.PreparedLayoutTextView")
                val prepared = cls.getMethod("getPreparedLayout")
                PreparedText(cls, prepared, prepared.returnType.getMethod("getLayout"), prepared.returnType.getMethod("getVerticalOffset"))
            } catch (e: Throwable) {
                // React Native before 0.80, or a minified app that kept other names: its text views are TextViews, or unread.
                null
            }
        }
        val access = preparedText ?: return null
        if (!access.view.isInstance(view)) return null
        val prepared = access.prepared.invoke(view) ?: return null
        val layout = access.layout.invoke(prepared) as? Layout ?: return null
        val offset = access.verticalOffset.invoke(prepared) as? Float ?: 0f
        // As its onDraw places the layout.
        return TracewayTextLayout(layout, view.paddingLeft.toFloat(), view.paddingTop + offset)
    }

    private val spanPaint = TextPaint()
    private val spanStyles = WeakHashMap<Any, TracewaySpanStyle>()

    /**
     * React Native styles a run of text with a span of its own that sets
     * the paint's typeface. Whatever the span's class, the typeface it
     * leaves on a paint tells its weight and slant, the font file's own
     * for a custom font. Asked once per span; spans are not changed after
     * they are made.
     */
    override fun spanStyle(span: Any): TracewaySpanStyle? {
        if (span !is MetricAffectingSpan) return null
        spanStyles[span]?.let { return if (it === NO_STYLE) null else it }
        val style = if (span.javaClass.name.startsWith("android.")) NO_STYLE else styleOf(span)
        spanStyles[span] = style
        return if (style === NO_STYLE) null else style
    }

    private fun styleOf(span: MetricAffectingSpan): TracewaySpanStyle {
        val paint = spanPaint
        paint.reset()
        paint.typeface = null
        try {
            span.updateDrawState(paint)
        } catch (e: Throwable) {
            return NO_STYLE
        }
        // A span that leaves the typeface alone changes something else (letter spacing, an inline view).
        val typeface = paint.typeface ?: return NO_STYLE
        var weight = when {
            Build.VERSION.SDK_INT >= 28 -> typeface.weight
            typeface.isBold -> 700
            else -> 400
        }
        if (paint.isFakeBoldText && weight < 700) weight = 700
        val italic = typeface.isItalic || paint.textSkewX != 0f
        if (weight !in 1..1000) weight = 400
        if (weight % 100 != 0) return TracewaySpanStyle(weight, italic)
        val index = (weight / 100 - 1) * 2 + (if (italic) 1 else 0)
        return SPAN_STYLES[index] ?: TracewaySpanStyle(weight, italic).also { SPAN_STYLES[index] = it }
    }

    // ---- images -----------------------------------------------------------------

    private val imageBounds = RectF()

    override fun bitmap(view: ImageView, bounds: RectF): Bitmap? {
        if (view !is DraweeView<*> || !view.hasHierarchy()) return null
        // A tinted image (tintColor) is an icon in one color: the recorder draws its shape in that color itself.
        if (view.colorFilter != null) return null
        val hierarchy = view.hierarchy as? GenericDraweeHierarchy ?: return null
        if (!hierarchy.hasImage()) return null
        val bitmap = actualImage(hierarchy.topLevelDrawable) ?: return null
        // Where the scale type (cover, contain, center, ...) draws the whole image, in the view.
        hierarchy.getActualImageBounds(imageBounds)
        if (imageBounds.width() > 0f && imageBounds.height() > 0f) {
            bounds.set(imageBounds)
            bounds.offset(view.paddingLeft.toFloat(), view.paddingTop.toFloat())
        }
        return bitmap
    }

    /** The bitmap of the image a drawee hierarchy shows: the actual image's layer, under Fresco's wrappers. */
    private fun actualImage(top: Drawable?): Bitmap? {
        var layers: Drawable? = top
        var depth = 0
        while (layers is ForwardingDrawable && depth++ < MAX_WRAPPERS) layers = layers.drawable
        val image = if (layers is ArrayDrawable) {
            // Background, placeholder, actual image, progress bar, retry, failure, overlays: Fresco's order.
            if (layers.numberOfLayers <= ACTUAL_IMAGE_LAYER) return null
            layers.getDrawable(ACTUAL_IMAGE_LAYER)
        } else {
            layers
        }
        return bitmapOf(image)
    }

    private fun bitmapOf(drawable: Drawable?): Bitmap? {
        var d = drawable
        var depth = 0
        while (d != null && depth++ < MAX_WRAPPERS) {
            when (d) {
                is BitmapDrawable -> return d.bitmap
                is RoundedBitmapDrawable -> return d.bitmap
                // Drawn rotated (EXIF): the bitmap as it is would replay on its side.
                is OrientedDrawable -> return null
                is ForwardingDrawable -> d = d.drawable
                // An animated image, a vector: nothing to copy.
                else -> return null
            }
        }
        return null
    }

    // ---- boxes ------------------------------------------------------------------

    private val radii = FloatArray(8)
    private val widths = FloatArray(4)
    private val colors = IntArray(4)
    private val boxes = WeakHashMap<View, TracewayBoxStyle>()

    override fun box(view: View): TracewayBoxStyle? {
        val clips = clips(view)
        // React Native's background is a layer drawable (its CompositeBackgroundDrawable); anything else is not its own.
        if (view.background !is LayerDrawable) return if (clips) CLIP_ONLY else null

        val fill = BackgroundStyleApplicator.getBackgroundColor(view) ?: 0
        val hasRadii = readRadii(view)
        val hasBorder = readBorder(view)
        if (fill ushr 24 == 0 && !hasRadii && !hasBorder) return if (clips) CLIP_ONLY else null
        // An image view clips its picture to its rounded corners itself.
        val clipsContent = clips || (hasRadii && view is ImageView)

        // The same box as last frame is the same object: a screen that does not change allocates nothing here.
        val last = boxes[view]
        if (last != null && last.fillColor == fill && last.clipsContent == clipsContent &&
            same(last.cornerRadii, radii, hasRadii) && same(last.borderWidths, widths, hasBorder) &&
            (!hasBorder || last.borderColors?.contentEquals(colors) == true)
        ) {
            return last
        }
        val box = TracewayBoxStyle(
            fillColor = fill,
            cornerRadii = if (hasRadii) radii.copyOf() else null,
            borderWidths = if (hasBorder) widths.copyOf() else null,
            borderColors = if (hasBorder) colors.copyOf() else null,
            clipsContent = clipsContent,
        )
        boxes[view] = box
        return box
    }

    /** `overflow: hidden` (or `scroll`): the view clips its children in its own draw pass. Scroll views clip as Android's do. */
    private fun clips(view: View): Boolean {
        if (view !is ReactOverflowView || view is ScrollView || view is HorizontalScrollView) return false
        val overflow = view.overflow
        return overflow == "hidden" || overflow == "scroll"
    }

    /**
     * The four corners' radii into [radii] (pixels), by the precedence React
     * Native resolves them with: the logical corner, the physical one, then
     * `borderRadius`. False when every corner is square.
     */
    private fun readRadii(view: View): Boolean {
        val density = view.resources.displayMetrics.density
        val w = view.width / density
        val h = view.height / density
        val rtl = view.layoutDirection == View.LAYOUT_DIRECTION_RTL
        val uniform = BackgroundStyleApplicator.getBorderRadius(view, BorderRadiusProp.BORDER_RADIUS)
        fun corner(at: Int, logical: BorderRadiusProp, logicalToo: BorderRadiusProp, physical: BorderRadiusProp) {
            val length = BackgroundStyleApplicator.getBorderRadius(view, logical)
                ?: BackgroundStyleApplicator.getBorderRadius(view, logicalToo)
                ?: BackgroundStyleApplicator.getBorderRadius(view, physical)
                ?: uniform
            radii[at] = if (length == null) 0f else resolve(length, w) * density
            radii[at + 1] = if (length == null) 0f else resolve(length, h) * density
        }
        // [radii] holds top-left, top-right, bottom-right, bottom-left. Right to left, React Native swaps the
        // sides of the logical and of the physical corners alike (its default, doLeftAndRightSwapInRTL).
        val left = if (rtl) 2 else 0
        val right = if (rtl) 0 else 2
        corner(left, BorderRadiusProp.BORDER_START_START_RADIUS, BorderRadiusProp.BORDER_TOP_START_RADIUS, BorderRadiusProp.BORDER_TOP_LEFT_RADIUS)
        corner(right, BorderRadiusProp.BORDER_END_START_RADIUS, BorderRadiusProp.BORDER_TOP_END_RADIUS, BorderRadiusProp.BORDER_TOP_RIGHT_RADIUS)
        corner(6 - left, BorderRadiusProp.BORDER_START_END_RADIUS, BorderRadiusProp.BORDER_BOTTOM_START_RADIUS, BorderRadiusProp.BORDER_BOTTOM_LEFT_RADIUS)
        corner(6 - right, BorderRadiusProp.BORDER_END_END_RADIUS, BorderRadiusProp.BORDER_BOTTOM_END_RADIUS, BorderRadiusProp.BORDER_BOTTOM_RIGHT_RADIUS)
        for (r in radii) if (r > 0f) return true
        return false
    }

    /** The number each length holds (dp, or percent): lengths are values, and an app uses a handful of them. */
    private val lengths = HashMap<LengthPercentage, Float>()
    private var resolveOne: Method? = null
    private var resolveTwo: Method? = null
    private var cornerHorizontal: Method? = null
    private var resolveLooked = false

    /** [length] against [reference] (dp): a number of dp, or a percentage of the side. */
    private fun resolve(length: LengthPercentage, reference: Float): Float {
        val number = lengths[length] ?: numberOf(length).also {
            if (lengths.size >= MAX_LENGTHS) lengths.clear()
            lengths[length] = it
        }
        return if (length.type == LengthPercentageType.PERCENT) number / 100f * reference else number
    }

    /**
     * The number a length was made with, which it keeps private: what it
     * resolves to against 100. `resolve(Float)` since React Native 0.79;
     * before, `resolve(width, height)` answered both radii of a corner.
     * 0 (a square corner) when neither is there.
     */
    private fun numberOf(length: LengthPercentage): Float {
        if (!resolveLooked) {
            resolveLooked = true
            val float = Float::class.javaPrimitiveType
            resolveOne = try {
                LengthPercentage::class.java.getMethod("resolve", float)
            } catch (e: Throwable) {
                null
            }
            if (resolveOne == null) {
                try {
                    val two = LengthPercentage::class.java.getMethod("resolve", float, float)
                    cornerHorizontal = two.returnType.getMethod("getHorizontal")
                    resolveTwo = two
                } catch (e: Throwable) {
                }
            }
        }
        return try {
            val one = resolveOne
            if (one != null) {
                one.invoke(length, 100f) as? Float ?: 0f
            } else {
                val corner = resolveTwo?.invoke(length, 100f, 100f) ?: return 0f
                cornerHorizontal?.invoke(corner) as? Float ?: 0f
            }
        } catch (e: Throwable) {
            0f
        }
    }

    /**
     * The four edges' border widths and colors into [widths] (pixels) and
     * [colors], left, top, right, bottom. False when no edge has a border.
     */
    private fun readBorder(view: View): Boolean {
        val density = view.resources.displayMetrics.density
        val rtl = view.layoutDirection == View.LAYOUT_DIRECTION_RTL
        val all = BackgroundStyleApplicator.getBorderWidth(view, LogicalEdge.ALL)
        val horizontal = BackgroundStyleApplicator.getBorderWidth(view, LogicalEdge.HORIZONTAL)
        val vertical = BackgroundStyleApplicator.getBorderWidth(view, LogicalEdge.VERTICAL)
        val block = BLOCK?.let { BackgroundStyleApplicator.getBorderWidth(view, it) }
        fun width(logical: LogicalEdge?, physical: LogicalEdge, axis: Float?, blockToo: Float?): Float {
            val dp = logical?.let { BackgroundStyleApplicator.getBorderWidth(view, it) }
                ?: BackgroundStyleApplicator.getBorderWidth(view, physical)
                ?: blockToo ?: axis ?: all ?: 0f
            return if (dp > 0f) dp * density else 0f
        }
        // Right to left, React Native swaps the sides of start and end and of left and right alike.
        val leftLogical = if (rtl) LogicalEdge.END else LogicalEdge.START
        val leftPhysical = if (rtl) LogicalEdge.RIGHT else LogicalEdge.LEFT
        val rightLogical = if (rtl) LogicalEdge.START else LogicalEdge.END
        val rightPhysical = if (rtl) LogicalEdge.LEFT else LogicalEdge.RIGHT
        widths[0] = width(leftLogical, leftPhysical, horizontal, null)
        widths[1] = width(BLOCK_START, LogicalEdge.TOP, vertical, block)
        widths[2] = width(rightLogical, rightPhysical, horizontal, null)
        widths[3] = width(BLOCK_END, LogicalEdge.BOTTOM, vertical, block)
        var any = false
        for (w in widths) if (w > 0f) any = true
        if (!any) return false

        colors[0] = color(view, leftLogical, leftPhysical, LogicalEdge.HORIZONTAL, null)
        colors[1] = color(view, BLOCK_START, LogicalEdge.TOP, LogicalEdge.VERTICAL, BLOCK)
        colors[2] = color(view, rightLogical, rightPhysical, LogicalEdge.HORIZONTAL, null)
        colors[3] = color(view, BLOCK_END, LogicalEdge.BOTTOM, LogicalEdge.VERTICAL, BLOCK)
        return true
    }

    /**
     * An edge's border color. React Native's getter answers black for an
     * edge whose color was never set, so the first color that is not black
     * wins, most specific edge first; black when all are.
     */
    private fun color(view: View, logical: LogicalEdge?, physical: LogicalEdge, axis: LogicalEdge, block: LogicalEdge?): Int {
        fun set(edge: LogicalEdge?): Int? =
            if (edge == null) null else BackgroundStyleApplicator.getBorderColor(view, edge)?.takeIf { it != BLACK }
        return set(logical) ?: set(physical) ?: set(block) ?: set(axis) ?: set(LogicalEdge.ALL) ?: BLACK
    }

    private fun same(kept: FloatArray?, now: FloatArray, present: Boolean): Boolean =
        if (present) kept != null && kept.contentEquals(now) else kept == null

    private companion object {
        const val MAX_WRAPPERS = 8
        const val ACTUAL_IMAGE_LAYER = 2
        const val MAX_LENGTHS = 256
        const val BLACK = 0xFF000000.toInt()
        const val NATIVE_ID_BLUR = "traceway-mask"
        const val NATIVE_ID_BLANK = "traceway-blank"
        val BLANK: TracewayMaskMode = TracewayMaskMode.blank()

        /** A view that only clips: no fill, no border, square corners. */
        val CLIP_ONLY = TracewayBoxStyle(clipsContent = true)

        /** Kept for a span that sets no typeface, so that it is asked once. */
        val NO_STYLE = TracewaySpanStyle()

        /** Weights 100 to 1000, upright and italic. */
        val SPAN_STYLES = arrayOfNulls<TracewaySpanStyle>(20)

        // The block edges are looked up by name: an enum value a React Native version lacks must not fail the class.
        val BLOCK_START: LogicalEdge? = edge("BLOCK_START")
        val BLOCK_END: LogicalEdge? = edge("BLOCK_END")
        val BLOCK: LogicalEdge? = edge("BLOCK")

        fun edge(name: String): LogicalEdge? = try {
            LogicalEdge.values().firstOrNull { it.name == name }
        } catch (e: Throwable) {
            null
        }
    }
}
