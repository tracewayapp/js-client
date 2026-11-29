package com.tracewayapp.reactnative

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.RectF
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.ColorDrawable
import android.os.Looper
import android.text.Layout
import android.text.SpannableString
import android.text.Spanned
import android.text.StaticLayout
import android.text.TextPaint
import android.text.style.StyleSpan
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageView
import com.facebook.drawee.backends.pipeline.Fresco
import com.facebook.drawee.drawable.ScalingUtils
import com.facebook.react.bridge.DynamicFromObject
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsForTests
import com.facebook.react.uimanager.DisplayMetricsHolder
import com.facebook.react.views.image.ReactImageView
import com.facebook.react.views.text.ReactTextView
import com.facebook.react.views.view.ReactViewGroup
import com.facebook.react.views.view.ReactViewManager
import com.facebook.soloader.SoLoader
import com.tracewayapp.traceway.TracewayMaskMode
import com.tracewayapp.traceway.tracewayMask
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * [ReactNativeViewDescriber] against React Native's real views, styled the
 * way its view managers style them: what it tells the recorder about their
 * boxes, images and text. The screen is 400 x 800 dp at 2 px per dp.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w400dp-h800dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ReactNativeViewDescriberTest {
    private lateinit var activity: Activity
    private val describer = ReactNativeViewDescriber()
    private lateinit var views: ReactViewManager

    @Before
    fun setUp() {
        // Before anything of React Native's is made: its feature flags are read in JavaScript's native code otherwise.
        ReactNativeFeatureFlagsForTests.setUp()
        SoLoader.setInTestMode()
        views = ReactViewManager()
        activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        DisplayMetricsHolder.initDisplayMetrics(activity)
    }

    /** [view] laid out [wDp] x [hDp] in the activity. */
    private fun <T : View> T.shown(wDp: Int, hDp: Int): T {
        activity.setContentView(FrameLayout(activity).also { it.addView(this, FrameLayout.LayoutParams(wDp * 2, hDp * 2)) })
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(wDp * 2, width)
        return this
    }

    // ---- boxes ------------------------------------------------------------------

    // The indexes of ReactViewManager's prop groups.
    private val borderRadius = 0
    private val borderTopLeftRadius = 1
    private val borderWidth = 0
    private val borderBottomWidth = 4
    private val borderColor = 0
    private val borderBottomColor = 4

    @Test
    fun aViewWithNothingToSayIsLeftToTheRecorder() {
        val plain = ReactViewGroup(activity).shown(100, 50)
        assertNull(describer.box(plain))
        // A view that is not React Native's keeps its own background.
        val native = View(activity).apply { background = ColorDrawable(Color.RED) }
        assertNull(describer.box(native))
    }

    @Test
    fun backgroundColorRadiusAndBorderAreRead() {
        val card = ReactViewGroup(activity).shown(200, 80)
        views.setBackgroundColor(card, Color.rgb(250, 240, 230))
        views.setBorderRadius(card, borderRadius, DynamicFromObject(12.0))
        views.setBorderWidth(card, borderWidth, 1.5f)
        views.setBorderColor(card, borderColor, Color.rgb(10, 20, 30))
        val box = describer.box(card)
        assertNotNull(box)
        assertEquals(Color.rgb(250, 240, 230), box!!.fillColor)
        // dp become pixels: 2 per dp here.
        assertArrayEquals(FloatArray(8) { 24f }, box.cornerRadii, 0.01f)
        assertArrayEquals(FloatArray(4) { 3f }, box.borderWidths, 0.01f)
        assertArrayEquals(IntArray(4) { Color.rgb(10, 20, 30) }, box.borderColors)
        assertFalse(box.clipsContent)
        // Unchanged, it is the same object next frame.
        assertSame(box, describer.box(card))

        // React Native changes the same drawable in place: the next answer has the new color.
        views.setBackgroundColor(card, Color.BLUE)
        assertEquals(Color.BLUE, describer.box(card)!!.fillColor)
    }

    @Test
    fun oneCornerOneEdgeAndPercentRadiiAreRead() {
        val view = ReactViewGroup(activity).shown(200, 100)
        views.setBorderRadius(view, borderTopLeftRadius, DynamicFromObject(8.0))
        views.setBorderWidth(view, borderBottomWidth, 2f)
        views.setBorderColor(view, borderBottomColor, Color.RED)
        val box = describer.box(view)!!
        assertEquals(0, box.fillColor)
        assertArrayEquals(floatArrayOf(16f, 16f, 0f, 0f, 0f, 0f, 0f, 0f), box.cornerRadii, 0.01f)
        assertArrayEquals(floatArrayOf(0f, 0f, 0f, 4f), box.borderWidths, 0.01f)
        assertEquals(Color.RED, box.borderColors!![3])

        // Percentages are Fabric's (the new architecture's), whose view tags are even.
        val pill = ReactViewGroup(activity).apply { id = 2 }.shown(200, 100)
        views.setBackgroundColor(pill, Color.GREEN)
        views.setBorderRadius(pill, borderRadius, DynamicFromObject("50%"))
        // Half of each side: 100 dp across, 50 dp down, in pixels.
        assertArrayEquals(floatArrayOf(200f, 100f, 200f, 100f, 200f, 100f, 200f, 100f), describer.box(pill)!!.cornerRadii, 0.01f)
    }

    @Test
    fun overflowHiddenClips() {
        val view = ReactViewGroup(activity).shown(100, 100)
        assertNull("overflow is visible by default", describer.box(view))
        views.setOverflow(view, "hidden")
        val clip = describer.box(view)!!
        assertTrue(clip.clipsContent)
        assertEquals(0, clip.fillColor)
        views.setBorderRadius(view, borderRadius, DynamicFromObject(50.0))
        val round = describer.box(view)!!
        assertTrue(round.clipsContent)
        assertArrayEquals(FloatArray(8) { 100f }, round.cornerRadii, 0.01f)
        views.setOverflow(view, "visible")
        assertFalse(describer.box(view)!!.clipsContent)
    }

    // ---- masks ------------------------------------------------------------------

    @Test
    fun nativeIdMarksAMask() {
        val view = ReactViewGroup(activity).shown(100, 50)
        assertNull(describer.mask(view))
        views.setNativeId(view, "traceway-mask")
        assertSame(TracewayMaskMode.blur(), describer.mask(view))
        views.setNativeId(view, "traceway-blank")
        assertTrue(describer.mask(view) is TracewayMaskMode.Blank)
        views.setNativeId(view, "header")
        assertNull(describer.mask(view))
        // A testID is the view's tag, which the SDK reads without the describer.
        views.setTestId(view, "traceway-mask")
        assertNull(describer.mask(view))
        assertEquals("traceway-mask", view.tag)
        assertSame(TracewayMaskMode.blur(), view.tracewayMask)
    }

    // ---- text -------------------------------------------------------------------

    /** A span of React Native's, which Kotlin cannot name: made as its text layout makes it. */
    private fun rnSpan(name: String, vararg args: Any?): Any {
        val cls = Class.forName("com.facebook.react.views.text.internal.span.$name")
        val constructor = cls.declaredConstructors.first { it.parameterTypes.size == args.size }
        constructor.isAccessible = true
        return constructor.newInstance(*args)
    }

    private fun customStyleSpan(style: Int, weight: Int): Any {
        val cls = Class.forName("com.facebook.react.views.text.internal.span.CustomStyleSpan")
        val constructor = cls.declaredConstructors.first { c -> c.parameterTypes.size == 5 }
        constructor.isAccessible = true
        return constructor.newInstance(style, weight, null, null, activity.assets)
    }

    @Test
    fun reactNativesStyleSpanTellsWeightAndSlant() {
        val bold = describer.spanStyle(customStyleSpan(android.graphics.Typeface.NORMAL, 700))!!
        assertEquals(700, bold.weight)
        assertEquals(false, bold.italic)
        val italic = describer.spanStyle(customStyleSpan(android.graphics.Typeface.ITALIC, -1))!!
        assertEquals(400, italic.weight)
        assertEquals(true, italic.italic)
        val light = describer.spanStyle(customStyleSpan(-1, 300))!!
        assertEquals(300, light.weight)
        // Spans that set no typeface, and Android's own (the recorder knows those), say nothing.
        assertNull(describer.spanStyle(rnSpan("CustomLetterSpacingSpan", 0.5f)))
        assertNull(describer.spanStyle(rnSpan("ReactForegroundColorSpan", Color.RED)))
        assertNull(describer.spanStyle(StyleSpan(android.graphics.Typeface.BOLD)))
        assertNull(describer.spanStyle("not a span"))
    }

    @Test
    fun aReactTextViewIsATextViewWithReactNativesSpans() {
        // What the recorder reads itself: the describer has nothing to add to the view, only to its spans.
        val text = SpannableString("Total due").apply {
            setSpan(customStyleSpan(android.graphics.Typeface.BOLD, -1), 0, 5, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            setSpan(rnSpan("ReactAbsoluteSizeSpan", 32), 0, 9, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
        // A view of the new architecture (Fabric's tags are even): it does not ask the old UI manager about inline views.
        val view = ReactTextView(activity).apply {
            id = 2
            setText(text)
        }.shown(200, 40)
        assertTrue(view is android.widget.TextView)
        assertNull(describer.textLayout(view))
        assertNull(describer.box(view))
        val styled = (view.text as Spanned).getSpans(0, 5, android.text.style.MetricAffectingSpan::class.java)
        assertTrue(styled.any { describer.spanStyle(it)?.weight == 700 })
    }

    @Test
    fun aPreparedLayoutTextViewsLayoutIsRead() {
        val paint = TextPaint().apply { textSize = 28f }
        val layout: Layout = StaticLayout.Builder.obtain("Prepared text", 0, 13, paint, 300).build()
        val viewClass = Class.forName("com.facebook.react.views.text.PreparedLayoutTextView")
        val view = viewClass.getConstructor(android.content.Context::class.java).newInstance(activity) as ViewGroup
        view.setPadding(10, 6, 0, 0)
        view.shown(200, 40)
        assertNull("nothing prepared yet", describer.textLayout(view))

        val preparedClass = Class.forName("com.facebook.react.views.text.PreparedLayout")
        val prepared = preparedClass.declaredConstructors.first().let { c ->
            c.isAccessible = true
            // (layout, maximumNumberOfLines, verticalOffset) in 0.81; later versions add fields after them.
            val args = arrayOfNulls<Any>(c.parameterTypes.size)
            args[0] = layout
            args[1] = 1
            args[2] = 4f
            for (i in 3 until args.size) args[i] = if (c.parameterTypes[i] == IntArray::class.java) IntArray(0) else 0
            c.newInstance(*args)
        }
        viewClass.getMethod("setPreparedLayout", preparedClass).invoke(view, prepared)
        val drawn = describer.textLayout(view)
        assertNotNull(drawn)
        assertSame(layout, drawn!!.layout)
        assertEquals(10f, drawn.left, 0f)
        assertEquals(6f + 4f, drawn.top, 0f)
        assertNull(describer.textLayout(ReactViewGroup(activity)))
    }

    // ---- images -----------------------------------------------------------------

    private fun photo(w: Int, h: Int): Bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.RED) }

    private fun reactImage(): ReactImageView {
        Fresco.initialize(activity)
        return ReactImageView(activity, Fresco.newDraweeControllerBuilder(), null, null)
    }

    @Test
    fun aReactImageViewsBitmapIsReadWhereItsResizeModeDrawsIt() {
        val image = reactImage().shown(100, 100)
        val bounds = RectF(0f, 0f, 200f, 200f)
        assertNull("nothing loaded yet", describer.bitmap(image, bounds))
        assertEquals(RectF(0f, 0f, 200f, 200f), bounds)

        // What Fresco's controller does when the image is decoded.
        val bitmap = photo(400, 200)
        image.hierarchy.setImage(BitmapDrawable(activity.resources, bitmap), 1f, true)
        // resizeMode "cover", React Native's default: as tall as the view, twice as wide, centered.
        image.hierarchy.setActualImageScaleType(ScalingUtils.ScaleType.CENTER_CROP)
        assertSame(bitmap, describer.bitmap(image, bounds))
        // Fresco rounds the offset its own way: a pixel either side.
        assertEquals(-100f, bounds.left, 1f)
        assertEquals(400f, bounds.width(), 0.01f)
        assertEquals(RectF(bounds.left, 0f, bounds.left + 400f, 200f), bounds)

        // "contain": as wide as the view, half as tall, centered.
        image.hierarchy.setActualImageScaleType(ScalingUtils.ScaleType.FIT_CENTER)
        assertSame(bitmap, describer.bitmap(image, bounds))
        assertEquals(RectF(0f, 50f, 200f, 150f), bounds)

        // tintColor: an icon in one color, which the recorder draws as a shape.
        image.setColorFilter(Color.BLUE, android.graphics.PorterDuff.Mode.SRC_IN)
        assertNull(describer.bitmap(image, bounds))
    }

    @Test
    fun aRoundedReactImageClipsItsPicture() {
        val image = reactImage().shown(48, 48)
        // The image view takes pixels: 24 dp, half its side.
        image.setBorderRadius(48f)
        val box = describer.box(image)!!
        assertTrue(box.clipsContent)
        assertArrayEquals(FloatArray(8) { 48f }, box.cornerRadii, 0.01f)
        // Fresco rounds the bitmap with a drawable of its own; the bitmap is still found.
        val bitmap = photo(96, 96)
        image.hierarchy.setImage(BitmapDrawable(activity.resources, bitmap), 1f, true)
        assertSame(bitmap, describer.bitmap(image, RectF()))
    }

    @Test
    fun anImageViewThatIsNotFrescosIsLeftToTheRecorder() {
        val plain = ImageView(activity).apply { setImageDrawable(BitmapDrawable(activity.resources, photo(10, 10))) }
        assertNull(describer.bitmap(plain, RectF()))
    }
}
