package com.tracewayapp.reactnative

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.BitmapDrawable
import android.os.Looper
import android.os.SystemClock
import android.text.SpannableString
import android.text.Spanned
import android.text.StaticLayout
import android.text.TextPaint
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import com.facebook.drawee.backends.pipeline.Fresco
import com.facebook.drawee.drawable.ScalingUtils
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.Callback
import com.facebook.react.bridge.DynamicFromObject
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.bridge.PromiseImpl
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsForTests
import com.facebook.react.uimanager.DisplayMetricsHolder
import com.facebook.react.views.image.ReactImageView
import com.facebook.react.views.text.ReactTextView
import com.facebook.react.views.view.ReactViewGroup
import com.facebook.react.views.view.ReactViewManager
import com.facebook.soloader.SoLoader
import com.tracewayapp.traceway.TracewayReplay
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPInputStream

/**
 * The whole path, as an app runs it: JavaScript's calls on the native
 * module start the Traceway Android SDK's replay engine, React Native's
 * real views are on screen, and what reaches the server's
 * `/api/recordings` is a wireframe that shows them. Only the server is a
 * fake. The screen is 400 x 800 dp at 1 px per dp.
 *
 * One test: the SDK's capture thread is one for the process, and
 * Robolectric ends it with the test that first used it.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w400dp-h800dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ReactNativeReplayTest {
    private val server = MockWebServer()
    private lateinit var views: ReactViewManager
    private lateinit var activity: Activity

    @After
    fun tearDown() {
        TracewayReplay.stop()
        TracewayReplay.viewDescriber = null
        server.shutdown()
    }

    /** A promise the test waits on, as JavaScript awaits it. */
    private class Answer {
        private val done = CountDownLatch(1)

        @Volatile
        var value: Any? = null
        val promise = PromiseImpl(
            Callback { args ->
                value = args.firstOrNull()
                done.countDown()
            },
            Callback { done.countDown() },
        )

        fun await(): Any? {
            assertTrue("the promise resolved", done.await(10, TimeUnit.SECONDS))
            return value
        }
    }

    /** What a device does every frame, for [ms]: draw the windows, then tell their observers. */
    private fun frames(ms: Long) {
        val root = activity.window.decorView
        val end = SystemClock.uptimeMillis() + ms
        while (SystemClock.uptimeMillis() < end) {
            val bitmap = Bitmap.createBitmap(root.width.coerceAtLeast(1), root.height.coerceAtLeast(1), Bitmap.Config.ARGB_8888)
            // Robolectric's graphics are not the subject: a view it cannot draw is still on screen.
            runCatching { root.draw(Canvas(bitmap)) }
            bitmap.recycle()
            if (root.viewTreeObserver.isAlive) root.viewTreeObserver.dispatchOnDraw()
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            Thread.sleep(20)
        }
    }

    /** Places [child] in [parent] as React Native's mounting layer does: the parent lays nothing out itself. */
    private fun <T : View> place(parent: ViewGroup, child: T, x: Int, y: Int, w: Int, h: Int): T {
        parent.addView(child)
        child.measure(
            View.MeasureSpec.makeMeasureSpec(w, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(h, View.MeasureSpec.EXACTLY),
        )
        child.layout(x, y, x + w, y + h)
        return child
    }

    private fun rnSpan(name: String, vararg args: Any?): Any {
        val cls = Class.forName("com.facebook.react.views.text.internal.span.$name")
        val constructor = cls.declaredConstructors.first { it.parameterTypes.size == args.size }
        constructor.isAccessible = true
        return constructor.newInstance(*args)
    }

    private var nextTag = 2

    /** A text view of the new architecture: Fabric's view tags are even, and such a view lays itself out. */
    private fun reactText(text: CharSequence): ReactTextView = ReactTextView(activity).apply {
        id = nextTag
        nextTag += 2
        setText(text)
    }

    private fun photo(w: Int, h: Int, color: Int): Bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888).apply {
        eraseColor(color)
        setHasAlpha(false)
    }

    private fun reactImage(bitmap: Bitmap): ReactImageView =
        ReactImageView(activity, Fresco.newDraweeControllerBuilder(), null, null).apply {
            // What Fresco's controller does when the image is decoded; resizeMode "cover".
            hierarchy.setImage(BitmapDrawable(activity.resources, bitmap), 1f, true)
            hierarchy.setActualImageScaleType(ScalingUtils.ScaleType.CENTER_CROP)
        }

    private fun preparedText(text: String): ViewGroup {
        val paint = TextPaint().apply {
            textSize = 16f
            color = Color.rgb(20, 30, 40)
        }
        val layout = StaticLayout.Builder.obtain(text, 0, text.length, paint, 200).build()
        val viewClass = Class.forName("com.facebook.react.views.text.PreparedLayoutTextView")
        val view = viewClass.getConstructor(android.content.Context::class.java).newInstance(activity) as ViewGroup
        val preparedClass = Class.forName("com.facebook.react.views.text.PreparedLayout")
        val constructor = preparedClass.declaredConstructors.first().apply { isAccessible = true }
        val args = arrayOfNulls<Any>(constructor.parameterTypes.size)
        args[0] = layout
        args[1] = 1
        args[2] = 0f
        for (i in 3 until args.size) args[i] = if (constructor.parameterTypes[i] == IntArray::class.java) IntArray(0) else 0
        viewClass.getMethod("setPreparedLayout", preparedClass).invoke(view, constructor.newInstance(*args))
        return view
    }

    // ---- reading what the server got -------------------------------------------------

    /**
     * The segments of the next upload, or null when none comes in time. Anything else that
     * reaches the port (a tool on the machine that looks at new local servers) is passed over.
     */
    private fun nextSegments(): JSONArray? {
        while (true) {
            val request = server.takeRequest(5, TimeUnit.SECONDS) ?: return null
            if (request.method != "POST" || request.path != "/api/recordings") continue
            assertEquals("Bearer tok", request.getHeader("Authorization"))
            assertEquals("gzip", request.getHeader("Content-Encoding"))
            val json = GZIPInputStream(request.body.inputStream()).readBytes().toString(Charsets.UTF_8)
            return JSONObject(json).getJSONArray("segments")
        }
    }

    private class Node(val json: JSONObject, val parent: Node?) {
        val style: String get() = json.optJSONObject("attributes")?.optString("style").orEmpty()
        val cls: String get() = json.optJSONObject("attributes")?.optString("class").orEmpty()
        val text: String? get() = if (json.optInt("type") == 3) json.optString("textContent") else null
        val children = ArrayList<Node>()
    }

    /** Every node of the last full snapshot in [events], parents first. */
    private fun snapshot(events: JSONArray): List<Node> {
        var document: JSONObject? = null
        for (i in 0 until events.length()) {
            val event = events.getJSONObject(i)
            if (event.getInt("type") == 2) document = event.getJSONObject("data").getJSONObject("node")
        }
        assertNotNull("a full snapshot", document)
        val out = ArrayList<Node>()
        fun walk(json: JSONObject, parent: Node?) {
            val node = Node(json, parent)
            parent?.children?.add(node)
            out.add(node)
            val kids = json.optJSONArray("childNodes") ?: return
            for (i in 0 until kids.length()) walk(kids.getJSONObject(i), node)
        }
        walk(document!!, null)
        return out
    }

    private fun List<Node>.withText(text: String): Node =
        firstOrNull { it.text == text }?.parent ?: throw AssertionError("no text \"$text\" in ${mapNotNull { it.text }}")

    private fun List<Node>.sized(w: Int, h: Int): Node =
        firstOrNull { it.style.contains(";width:${w}px;height:${h}px;") }
            ?: throw AssertionError("no ${w}x$h box in ${map { it.style }.filter { it.isNotEmpty() }}")

    @Test
    fun reactNativeViewsReachTheServerAsAWireframe() {
        // Before anything of React Native's is made: its feature flags are read in JavaScript's native code otherwise.
        ReactNativeFeatureFlagsForTests.setUp()
        SoLoader.setInTestMode()
        views = ReactViewManager()
        val app = RuntimeEnvironment.getApplication()
        DisplayMetricsHolder.initDisplayMetrics(app)
        Fresco.initialize(app)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = MockResponse().setResponseCode(200)
        }
        server.start()

        // ---- JavaScript starts replay ----
        val module = TracewayReactNativeModule(BridgeReactContext(app))
        module.initialize()
        val started = Answer()
        module.replayStart(
            JavaOnlyMap.of("token", "tok", "url", server.url("/api/recordings").toString(), "debug", false, "fps", 5.0),
            started.promise,
        )
        assertEquals(true, started.await())
        assertTrue(TracewayReplay.isRunning)
        module.replaySetSession("session-1")
        module.replaySetScreen("/home")
        module.replayApply(
            JavaOnlyMap.of("mode", "buffer", "maxAgeMs", 600_000.0, "sessionSampled", true, "maskAllInputs", true, "images", "always"),
        )

        // ---- a React Native screen ----
        activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val content = FrameLayout(activity)
        activity.setContentView(content)
        val root = ReactViewGroup(activity)
        content.addView(root, FrameLayout.LayoutParams(400, 700))
        shadowOf(Looper.getMainLooper()).idle()
        views.setBackgroundColor(root, Color.WHITE)

        // <View style={{backgroundColor, borderRadius: 12, borderWidth: 2, borderColor}}><Text>…</Text></View>
        val card = place(root, ReactViewGroup(activity), 20, 20, 220, 80)
        views.setBackgroundColor(card, Color.rgb(250, 240, 230))
        views.setBorderRadius(card, 0, DynamicFromObject(12.0))
        views.setBorderWidth(card, 0, 2f)
        views.setBorderColor(card, 0, Color.rgb(10, 20, 30))
        val title = SpannableString("Total due today").apply {
            setSpan(rnSpan("ReactAbsoluteSizeSpan", 18), 0, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            setSpan(rnSpan("ReactForegroundColorSpan", Color.rgb(1, 2, 3)), 0, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            val style = Class.forName("com.facebook.react.views.text.internal.span.CustomStyleSpan")
                .declaredConstructors.first { it.parameterTypes.size == 5 }.apply { isAccessible = true }
            setSpan(style.newInstance(Typeface.BOLD, -1, null, null, activity.assets), 0, 5, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            setSpan(style.newInstance(Typeface.ITALIC, -1, null, null, activity.assets), 10, 15, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
        place(card, reactText(title), 10, 10, 200, 30)

        // <View style={{width: 60, height: 60, borderRadius: 30, overflow: 'hidden'}}><Image/></View>: the image spills.
        val avatar = place(root, ReactViewGroup(activity), 20, 120, 60, 60)
        views.setBorderRadius(avatar, 0, DynamicFromObject(30.0))
        views.setOverflow(avatar, "hidden")
        place(avatar, reactImage(photo(240, 240, Color.BLUE)), 0, 0, 120, 120)

        // <Image style={{width: 200, height: 100}}/> of a square picture: cover crops it.
        place(root, reactImage(photo(300, 300, Color.RED)), 20, 200, 200, 100)

        // <View testID="traceway-mask">: BaseViewManager.setTestId sets the view's tag.
        val masked = place(root, ReactViewGroup(activity), 20, 320, 300, 130)
        views.setTestId(masked, "traceway-mask")
        place(masked, reactText("card 4111 1111"), 0, 0, 200, 24)
        place(masked, reactImage(photo(100, 100, Color.GREEN)), 0, 30, 100, 100)

        // <View testID="traceway-blank">
        val blank = place(root, ReactViewGroup(activity), 20, 460, 300, 30)
        views.setTestId(blank, "traceway-blank")
        place(blank, reactText("balance 9000"), 0, 0, 200, 24)

        // <View nativeID="traceway-mask">: the marker React Native keeps a view and its children together for.
        val byNativeId = place(root, ReactViewGroup(activity), 20, 540, 300, 30)
        views.setNativeId(byNativeId, "traceway-mask")
        place(byNativeId, reactText("iban DE89"), 0, 0, 200, 24)

        // <Text> with enablePreparedTextLayout.
        place(root, preparedText("Prepared layout text"), 20, 500, 220, 30)

        // Pictures are copied in one frame and encoded off the main thread; a later frame shows them.
        frames(2500)

        // ---- JavaScript reports an exception ----
        val flushed = Answer()
        module.replayFlush(300.0, "exception-1", false, flushed.promise)
        assertEquals(true, flushed.await())
        val drained = Answer()
        module.replayDrain(8000.0, drained.promise)
        assertEquals(true, drained.await())

        val segments = nextSegments()
        assertNotNull("a POST to /api/recordings", segments)
        assertEquals(1, segments!!.length())
        val segment = segments.getJSONObject(0)
        assertEquals("exception-1", segment.getString("exceptionId"))
        assertEquals("session-1", segment.getString("sessionId"))
        assertEquals(0, segment.getInt("segmentIndex"))
        val events = segment.getJSONArray("events")
        val meta = (0 until events.length()).map { events.getJSONObject(it) }.first { it.getInt("type") == 4 }
        assertEquals("/home", meta.getJSONObject("data").getString("href"))
        val nodes = snapshot(events)
        val texts = nodes.mapNotNull { it.text }

        // ---- ReactViewGroup: fill, radius, border ----
        val cardNode = nodes.sized(220, 80)
        assertTrue(cardNode.style, cardNode.style.contains("background-color:#faf0e6;"))
        assertTrue(cardNode.style, cardNode.style.contains("border-radius:12px;"))
        assertTrue(cardNode.style, cardNode.style.contains("box-shadow:inset 0 0 0 2px #0a141e;"))

        // ---- ReactTextView: text, with React Native's bold and italic ----
        assertTrue(texts.toString(), texts.containsAll(listOf("Total", " due ", "today")))
        val bold = nodes.withText("Total")
        assertTrue(bold.style, bold.style.contains("font-weight:700;"))
        assertTrue(bold.style, bold.style.contains("color:#010203;"))
        assertTrue(bold.style, bold.style.contains("font-size:18px;"))
        assertFalse(nodes.withText(" due ").style.contains("font-weight"))
        assertTrue(nodes.withText("today").style.contains("font-style:italic;"))

        // ---- overflow: hidden with rounded corners, clipping a picture that spills ----
        val avatarNode = nodes.sized(60, 60)
        assertTrue(avatarNode.style, avatarNode.style.contains("overflow:hidden;"))
        assertTrue(avatarNode.style, avatarNode.style.contains("border-radius:30px;"))
        val avatarPicture = avatarNode.children.single()
        assertTrue(avatarPicture.cls, avatarPicture.cls.startsWith("im p"))
        assertTrue(avatarPicture.style, avatarPicture.style.contains("width:120px;height:120px;"))

        // ---- ReactImageView: a picture, placed as resizeMode cover draws it ----
        val picture = nodes.sized(200, 100)
        assertTrue(picture.cls, picture.cls.startsWith("im p"))
        // Fresco rounds the offset its own way: 49 or 50.
        assertTrue(picture.style, Regex("background-size:200px 200px;background-position:0px -(49|50)px;").containsMatchIn(picture.style))
        val pictureStyles = nodes.mapNotNull { it.json.optJSONObject("attributes")?.optString("_cssText") }.filter { it.startsWith(".im.p") }
        assertEquals("the two pictures outside the mask", 2, pictureStyles.size)
        assertTrue(pictureStyles.all { it.contains("background:url(data:image/jpeg;base64,") })

        // ---- testID="traceway-mask": text as stars, the picture a placeholder ----
        assertTrue(texts.toString(), texts.contains("**** **** ****"))
        assertTrue(texts.none { it.contains("4111") })
        val maskedPicture = nodes.sized(100, 100)
        assertEquals("im", maskedPicture.cls)

        // ---- nativeID="traceway-mask": the same, read by the describer ----
        assertTrue(texts.toString(), texts.contains("**** ****"))
        assertTrue(texts.none { it.contains("DE89") })

        // ---- testID="traceway-blank": a box, nothing inside ----
        assertTrue(texts.none { it.contains("9000") })
        assertEquals("mk", nodes.sized(300, 30).cls)

        // ---- PreparedLayoutTextView: its text ----
        val prepared = nodes.withText("Prepared layout text")
        assertTrue(prepared.style, prepared.style.contains("font-size:16px;"))
        assertTrue(prepared.style, prepared.style.contains("color:#141e28;"))

        // ---- images off: the same screen records placeholders, and what was recorded is dropped ----
        module.replayApply(
            JavaOnlyMap.of("mode", "buffer", "maxAgeMs", 600_000.0, "sessionSampled", true, "maskAllInputs", true, "images", "off"),
        )
        frames(1000)
        val again = Answer()
        module.replayFlush(300.0, "exception-2", false, again.promise)
        assertEquals(true, again.await())
        val drainedAgain = Answer()
        module.replayDrain(8000.0, drainedAgain.promise)
        assertEquals(true, drainedAgain.await())
        var second: JSONObject? = null
        while (second == null) {
            val candidates = nextSegments() ?: break
            for (i in 0 until candidates.length()) {
                if (candidates.getJSONObject(i).optString("exceptionId") == "exception-2") second = candidates.getJSONObject(i)
            }
        }
        assertNotNull("the second clip", second)
        val offNodes = snapshot(second!!.getJSONArray("events"))
        assertEquals("im", offNodes.sized(200, 100).cls)
        assertTrue(offNodes.none { it.cls.startsWith("im p") })
        assertTrue(offNodes.none { (it.json.optJSONObject("attributes")?.optString("_cssText") ?: "").startsWith(".im.p") })

        // ---- JavaScript stops replay ----
        module.replayStop()
        assertFalse(TracewayReplay.isRunning)
        val late = Answer()
        module.replayFlush(300.0, "exception-3", false, late.promise)
        assertEquals(false, late.await())
    }
}
