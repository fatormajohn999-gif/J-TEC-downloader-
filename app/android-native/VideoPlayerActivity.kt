package com.omnidrop.app.plugin

import android.app.Activity
import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.ClipDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.Icon
import android.graphics.drawable.LayerDrawable
import android.media.AudioManager
import android.media.MediaPlayer
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.text.TextUtils
import android.util.Rational
import android.util.TypedValue
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import android.widget.VideoView
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter
import java.util.Date
import java.util.HashSet
import java.util.Locale

/**
 * OmniDrop Fullscreen Android Video Player.
 * Built with pure Android SDK (VideoView + custom vector Drawables).
 * Features:
 * - Clean fullscreen immersive playback with native Android auto-rotation.
 * - Single tap toggles playback controls; auto-hides after 3s during playback.
 * - Double-tap left/right halves to rewind/forward 10 seconds with animated feedback.
 * - Center play/pause button and conditional previous/next buttons for playlists.
 * - Smooth bottom seekbar with elapsed time, total duration, and scrub preview.
 * - Left/right vertical drag for brightness & volume, horizontal swipe for playlist navigation.
 * - Persistent per-video playback position, favorites, and audio extraction preserved.
 */
class VideoPlayerActivity : Activity() {

    companion object {
        private const val ACTION_PIP_PLAY_PAUSE = "com.omnidrop.app.ACTION_PIP_PLAY_PAUSE"
        private const val PIP_CONTROL_REQUEST_CODE = 202
        private const val PREFS_PLAYBACK = "omnidrop_playback_positions"
        private const val PREFS_PLAYER_UI = "omnidrop_player_prefs"
        private const val KEY_SWIPE_HINT_SHOWN = "swipe_hint_shown"
        private const val ACCENT_HEX = "#FF5722"
        private const val CONTROLS_HIDE_DELAY_MS = 3000L

        private val sharedPlaylist = ArrayList<PlaylistItem>()

        fun setPlaylist(items: List<PlaylistItem>) {
            sharedPlaylist.clear()
            sharedPlaylist.addAll(items)
        }

        fun getPlaylist(): List<PlaylistItem> {
            return ArrayList(sharedPlaylist)
        }

        fun recordCrash(context: Context, t: Throwable) {
            try {
                val file = File(context.filesDir, "last_crash.txt")
                val sw = StringWriter()
                val pw = PrintWriter(sw)
                t.printStackTrace(pw)
                val stackTrace = sw.toString()
                val content = "TIMESTAMP: ${Date()}\nCOMPONENT: VideoPlayerActivity\nERROR: ${t.javaClass.name}: ${t.message}\n\n$stackTrace\n"
                file.writeText(content, Charsets.UTF_8)
            } catch (_: Exception) {}
        }
    }

    data class PlaylistItem(
        val uri: String,
        val title: String,
        val platform: String? = null,
        val fileName: String? = null,
        val size: Long = 0L
    )

    private val playlist = ArrayList<PlaylistItem>()
    private var currentIndex = 0

    private var isPipReceiverRegistered = false
    private val pipActionReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == ACTION_PIP_PLAY_PAUSE) {
                togglePlayback(showCenterFlash = false)
                updatePipActions()
            }
        }
    }

    // Root & Video Layers
    private lateinit var rootContainer: FrameLayout
    private lateinit var videoContentContainer: FrameLayout
    private lateinit var videoView: VideoView
    private lateinit var thumbnailImageView: ImageView
    private lateinit var touchOverlay: View
    private lateinit var loadingSpinner: ProgressBar

    // Controls Overlay (HUD)
    private lateinit var hudOverlay: FrameLayout
    private lateinit var topBarLayout: LinearLayout
    private lateinit var bottomBarLayout: LinearLayout
    private lateinit var centerControlsRow: LinearLayout

    private lateinit var titleTextView: TextView
    private lateinit var playlistCounterTextView: TextView
    private lateinit var favoriteStarButton: ImageView
    private lateinit var audioExtractBtn: ImageView
    private lateinit var prevVideoBtn: ImageView
    private lateinit var nextVideoBtn: ImageView
    private lateinit var playPauseButton: ImageView
    private lateinit var currentTimeTextView: TextView
    private lateinit var totalTimeTextView: TextView
    private lateinit var seekBar: SeekBar
    private lateinit var seekTooltipTextView: TextView

    // Skip & Gesture Feedback Overlays
    private lateinit var leftSkipFeedback: LinearLayout
    private lateinit var leftSkipArrowView: TextView
    private lateinit var leftSkipLabelView: TextView
    private lateinit var rightSkipFeedback: LinearLayout
    private lateinit var rightSkipArrowView: TextView
    private lateinit var rightSkipLabelView: TextView
    private lateinit var centerFlashView: ImageView
    private lateinit var toastBannerView: TextView
    private lateinit var swipeHintOverlay: LinearLayout
    private lateinit var errorOverlay: LinearLayout

    // Brightness and Volume Gesture HUD
    private lateinit var gestureHudCard: LinearLayout
    private lateinit var gestureHudIcon: TextView
    private lateinit var gestureHudValue: TextView
    private lateinit var gestureHudProgress: View
    private lateinit var audioManager: AudioManager
    private var touchSlop: Int = 16

    private enum class TouchMode { NONE, VERTICAL_BRIGHTNESS, VERTICAL_VOLUME, HORIZONTAL_FLING }
    private var activeTouchMode = TouchMode.NONE
    private var touchDownX: Float = 0f
    private var touchDownY: Float = 0f
    private var initialBrightness: Float = 0.5f
    private var initialVolume: Int = 0

    // Double-tap chaining state (prevents single-tap conflict during rapid seeks)
    private var lastDoubleTapSkipTime = 0L
    private var lastDoubleTapSide = 0 // -1 left, 1 right, 0 none
    private var accumulatedSkipSeconds = 0
    private var suppressNextSingleTapConfirmed = false

    private val mainHandler = Handler(Looper.getMainLooper())
    private var mediaPlayer: MediaPlayer? = null
    private var isControlsVisible = true
    private var isUserTrackingSeek = false
    private var defaultSpeedFactor = 1.0f

    // Settings-driven behavior
    private var currentRepeatMode = "off"
    private var autoPlayNext = true
    private var resumePlaybackEnabled = true
    private var keepScreenOnEnabled = true
    private var autoPipEnabled = true
    private var gesturesEnabled = true
    private var hideInRecentsEnabled = false
    private var consecutiveLoadFailures = 0

    // Safe playback state
    @Volatile private var playerReady = false
    private var videoW = 0
    private var videoH = 0

    private var currentVideoUri: Uri? = null
    private var currentVideoTitle: String = "OmniDrop Video"
    private lateinit var gestureDetector: GestureDetector

    private val hideControlsRunnable = Runnable {
        try { hideControls() } catch (_: Throwable) {}
    }

    private val hideLeftSkipRunnable = Runnable {
        try {
            leftSkipFeedback.animate()
                .alpha(0f)
                .setDuration(220)
                .withEndAction { leftSkipFeedback.visibility = View.GONE }
                .start()
            accumulatedSkipSeconds = 0
            lastDoubleTapSide = 0
        } catch (_: Throwable) {}
    }

    private val hideRightSkipRunnable = Runnable {
        try {
            rightSkipFeedback.animate()
                .alpha(0f)
                .setDuration(220)
                .withEndAction { rightSkipFeedback.visibility = View.GONE }
                .start()
            accumulatedSkipSeconds = 0
            lastDoubleTapSide = 0
        } catch (_: Throwable) {}
    }

    private val hideToastBannerRunnable = Runnable {
        try {
            toastBannerView.animate().alpha(0f).setDuration(240).withEndAction {
                try { toastBannerView.visibility = View.GONE } catch (_: Throwable) {}
            }.start()
        } catch (_: Throwable) {}
    }

    private val hideGestureHudRunnable = Runnable {
        try {
            gestureHudCard.animate().alpha(0f).setDuration(220).withEndAction {
                try { gestureHudCard.visibility = View.GONE } catch (_: Throwable) {}
            }.start()
        } catch (_: Throwable) {}
    }

    private val hideSwipeHintRunnable = Runnable {
        try { dismissSwipeHint() } catch (_: Throwable) {}
    }

    private val updateProgressRunnable = object : Runnable {
        override fun run() {
            try {
                if (isFinishing || isDestroyed || !playerReady) return
                val isPlaying = try { videoView.isPlaying } catch (_: Throwable) { false }
                if (!isUserTrackingSeek && isPlaying) {
                    val current = try { videoView.currentPosition } catch (_: Throwable) { 0 }
                    val total = try { videoView.duration } catch (_: Throwable) { 0 }
                    if (total > 0) {
                        seekBar.max = total
                        seekBar.progress = current
                        currentTimeTextView.text = formatTime(current)
                        totalTimeTextView.text = formatTime(total)
                    }
                }
            } catch (t: Throwable) {
                recordCrash(this@VideoPlayerActivity, t)
            }
            try {
                if (!isFinishing && !isDestroyed) {
                    mainHandler.postDelayed(this, 150)
                }
            } catch (_: Throwable) {}
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            val notifId = intent.getIntExtra("notif_id", -1)
            if (notifId > 0) {
                NotificationHelper.cancelNotification(this, notifId)
            }

            audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
            touchSlop = ViewConfiguration.get(this).scaledTouchSlop

            configureFullscreenWindow()
            parseIntentData()
            loadNativeSettings()
            applyWindowFlagsFromSettings()

            if (savedInstanceState != null) {
                currentIndex = savedInstanceState.getInt("saved_index", currentIndex)
                currentRepeatMode = savedInstanceState.getString("saved_repeat", currentRepeatMode) ?: "off"
            }

            buildPlayerUI()
            setupGestures()
            hideSystemUI()

            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    registerReceiver(pipActionReceiver, IntentFilter(ACTION_PIP_PLAY_PAUSE), Context.RECEIVER_NOT_EXPORTED)
                } else {
                    registerReceiver(pipActionReceiver, IntentFilter(ACTION_PIP_PLAY_PAUSE))
                }
                isPipReceiverRegistered = true
            } catch (_: Throwable) {}

            loadVideoAtCurrentIndex(animate = false, slideLeft = true)
            checkAndShowSwipeHint()
        } catch (t: Throwable) {
            recordCrash(this, t)
            Toast.makeText(this, "Could not open video player", Toast.LENGTH_SHORT).show()
            finish()
        }
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        if (intent != null) {
            setIntent(intent)
            val notifId = intent.getIntExtra("notif_id", -1)
            if (notifId > 0) {
                NotificationHelper.cancelNotification(this, notifId)
            }
            parseIntentData()
            loadVideoAtCurrentIndex(animate = false, slideLeft = true)
        }
    }

    private fun configureFullscreenWindow() {
        try {
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS)
            window.statusBarColor = Color.TRANSPARENT
            window.navigationBarColor = Color.TRANSPARENT

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val lp = window.attributes
                lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                window.attributes = lp
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                window.setDecorFitsSystemWindows(false)
            }
        } catch (_: Throwable) {}
    }

    private fun parseIntentData() {
        val rawUriStr = intent.getStringExtra("video_uri") ?: intent.getStringExtra("uri")
        val initialUri = intent.data ?: rawUriStr?.takeIf { it.isNotBlank() }?.let { Uri.parse(it) }
        val initialTitle = intent.getStringExtra("video_title")
            ?: intent.getStringExtra("title")
            ?: "OmniDrop Video"
        val targetIndex = intent.getIntExtra("current_index", 0)

        playlist.clear()
        val fromHolder = getPlaylist()
        if (fromHolder.isNotEmpty()) {
            val seen = HashSet<String>()
            for (it in fromHolder) {
                if (it.uri.isNotBlank() && seen.add(it.uri)) {
                    playlist.add(it)
                }
            }
        }

        if (initialUri != null) {
            val initialUriStr = initialUri.toString()
            val foundIdx = playlist.indexOfFirst { it.uri == initialUriStr }
            if (foundIdx >= 0) {
                currentIndex = foundIdx
            } else {
                playlist.add(0, PlaylistItem(initialUriStr, initialTitle, "Other"))
                currentIndex = 0
            }
        } else {
            currentIndex = targetIndex.coerceIn(0, (playlist.size - 1).coerceAtLeast(0))
        }
    }

    private fun loadNativeSettings() {
        val prefs = getSharedPreferences(VideoDownloaderPlugin.PREFS_NAME, Context.MODE_PRIVATE)
        autoPlayNext = prefs.getBoolean("auto_play_next", true)
        currentRepeatMode = prefs.getString("repeat_mode", "off") ?: "off"
        resumePlaybackEnabled = prefs.getBoolean("player_resume_playback", true)
        keepScreenOnEnabled = prefs.getBoolean("player_keep_screen_on", true)
        autoPipEnabled = prefs.getBoolean("player_auto_pip", true)
        gesturesEnabled = prefs.getBoolean("player_brightness_volume_gestures", true)
        hideInRecentsEnabled = prefs.getBoolean("privacy_hide_recents", false)
        defaultSpeedFactor = prefs.getFloat("player_default_speed", 1.0f).coerceIn(0.5f, 2.0f)
    }

    private fun applyWindowFlagsFromSettings() {
        try {
            if (keepScreenOnEnabled) {
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
            if (hideInRecentsEnabled) {
                window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
            }
        } catch (_: Throwable) {}
    }

    private fun dp(value: Int): Int {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics
        ).toInt()
    }

    private fun applyVideoSizing() {
        try {
            if (isFinishing || isDestroyed || !playerReady) return
            val vw = videoW
            val vh = videoH
            val cw = rootContainer.width
            val ch = rootContainer.height
            if (vw <= 0 || vh <= 0 || cw <= 0 || ch <= 0) return

            val videoAspect = vw.toFloat() / vh.toFloat()
            val containerAspect = cw.toFloat() / ch.toFloat()

            val targetWidth: Int
            val targetHeight: Int
            if (videoAspect > containerAspect) {
                targetWidth = cw
                targetHeight = (cw / videoAspect).toInt().coerceAtLeast(1)
            } else {
                targetHeight = ch
                targetWidth = (ch * videoAspect).toInt().coerceAtLeast(1)
            }

            val curLp = videoView.layoutParams as? FrameLayout.LayoutParams
            if (curLp == null || curLp.width != targetWidth || curLp.height != targetHeight) {
                videoView.post {
                    try {
                        if (isFinishing || isDestroyed || !playerReady) return@post
                        videoView.layoutParams = FrameLayout.LayoutParams(targetWidth, targetHeight).apply {
                            this.gravity = Gravity.CENTER
                        }
                    } catch (t: Throwable) {
                        recordCrash(this, t)
                    }
                }
            }
        } catch (t: Throwable) {
            recordCrash(this, t)
        }
    }

    private fun buildPlayerUI() {
        rootContainer = FrameLayout(this).apply {
            this.setBackgroundColor(Color.BLACK)
        }
        rootContainer.addOnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
            if (!playerReady) return@addOnLayoutChangeListener
            if (left != oldLeft || top != oldTop || right != oldRight || bottom != oldBottom) {
                applyVideoSizing()
            }
        }

        // 1. Video Container (VideoView + Thumbnail placeholder)
        videoContentContainer = FrameLayout(this).apply {
            this.clipChildren = true
            this.clipToPadding = true
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            ).apply {
                this.gravity = Gravity.CENTER
            }
        }

        videoView = VideoView(this).apply {
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            ).apply {
                this.gravity = Gravity.CENTER
            }
        }
        videoContentContainer.addView(videoView)

        thumbnailImageView = ImageView(this).apply {
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            ).apply {
                this.gravity = Gravity.CENTER
            }
            this.scaleType = ImageView.ScaleType.FIT_CENTER
            this.visibility = View.GONE
        }
        videoContentContainer.addView(thumbnailImageView)

        rootContainer.addView(videoContentContainer)

        // 2. Buffering / Loading Spinner
        loadingSpinner = ProgressBar(this).apply {
            this.isIndeterminate = true
            this.indeterminateTintList = ColorStateList.valueOf(Color.parseColor(ACCENT_HEX))
            this.visibility = View.GONE
            val size = dp(44)
            this.layoutParams = FrameLayout.LayoutParams(size, size).apply {
                this.gravity = Gravity.CENTER
            }
        }
        rootContainer.addView(loadingSpinner)

        // 3. Dedicated Touch & Gesture Surface (receives taps and swipes when not handled by visible HUD buttons)
        touchOverlay = View(this).apply {
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            this.isClickable = true
            this.isFocusable = false
        }
        rootContainer.addView(touchOverlay)

        // 4. Gesture Visual Feedback Overlays (Double-tap -10s/+10s, center flash, brightness/volume HUD)
        buildGestureOverlays()

        // 5. Fullscreen Controls HUD (Top bar + Center transport + Bottom seekbar)
        hudOverlay = FrameLayout(this).apply {
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            this.isClickable = false
            this.isFocusable = false
        }

        buildTopBar()
        buildCenterTransport()
        buildBottomBar()

        // Respect notch / cutout and navigation gesture insets cleanly without resizing video
        hudOverlay.setOnApplyWindowInsetsListener { _, insets ->
            try {
                val topInset: Int
                val bottomInset: Int
                val leftInset: Int
                val rightInset: Int

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    val sys = insets.getInsetsIgnoringVisibility(
                        WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()
                    )
                    topInset = sys.top
                    bottomInset = sys.bottom
                    leftInset = sys.left
                    rightInset = sys.right
                } else {
                    @Suppress("DEPRECATION")
                    topInset = insets.systemWindowInsetTop
                    @Suppress("DEPRECATION")
                    bottomInset = insets.systemWindowInsetBottom
                    @Suppress("DEPRECATION")
                    leftInset = insets.systemWindowInsetLeft
                    @Suppress("DEPRECATION")
                    rightInset = insets.systemWindowInsetRight
                }

                topBarLayout.setPadding(
                    dp(12) + leftInset,
                    dp(12) + topInset,
                    dp(12) + rightInset,
                    dp(20)
                )
                bottomBarLayout.setPadding(
                    dp(16) + leftInset,
                    dp(20),
                    dp(16) + rightInset,
                    dp(16) + bottomInset
                )
            } catch (_: Throwable) {}
            insets
        }

        rootContainer.addView(hudOverlay)

        // 6. Error Fallback Overlay
        buildErrorOverlay()
        rootContainer.addView(errorOverlay)

        setContentView(rootContainer)
        updatePlaylistControlsVisibility()
    }

    private fun buildTopBar() {
        topBarLayout = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
            this.setPadding(dp(12), dp(16), dp(12), dp(20))
            this.isClickable = true
            this.background = GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                intArrayOf(Color.parseColor("#BF000000"), Color.TRANSPARENT)
            )
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.gravity = Gravity.TOP
            }
        }

        // Back button (clean crisp vector arrow)
        val backBtn = ImageView(this).apply {
            this.setImageDrawable(createBackArrowDrawable(Color.WHITE))
            this.scaleType = ImageView.ScaleType.CENTER
            this.contentDescription = "Back"
            this.background = createCircleTapDrawable()
            val lp = LinearLayout.LayoutParams(dp(44), dp(44)).apply {
                this.rightMargin = dp(8)
            }
            this.layoutParams = lp
            this.setOnClickListener {
                finish()
            }
        }
        topBarLayout.addView(backBtn)

        // Video Title (clean sans-serif)
        titleTextView = TextView(this).apply {
            this.text = currentVideoTitle
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            this.setSingleLine(true)
            this.ellipsize = TextUtils.TruncateAt.END
            this.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        topBarLayout.addView(titleTextView)

        // Playlist Position text (shown ONLY when playlist.size > 1, unboxed)
        playlistCounterTextView = TextView(this).apply {
            this.text = "${currentIndex + 1} / ${playlist.size}"
            this.setTextColor(Color.parseColor("#B3FFFFFF"))
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            this.typeface = Typeface.SANS_SERIF
            this.fontFeatureSettings = "tnum"
            this.gravity = Gravity.CENTER
            this.visibility = if (playlist.size > 1) View.VISIBLE else View.GONE
            this.layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.leftMargin = dp(10)
            }
        }
        topBarLayout.addView(playlistCounterTextView)

        // Favorite toggle icon (clean unboxed 44dp)
        favoriteStarButton = ImageView(this).apply {
            this.scaleType = ImageView.ScaleType.CENTER
            this.contentDescription = "Favorite"
            this.background = createCircleTapDrawable()
            this.layoutParams = LinearLayout.LayoutParams(dp(44), dp(44)).apply {
                this.leftMargin = dp(4)
            }
            this.setOnClickListener {
                resetAutoHideTimer()
                toggleCurrentFavorite()
            }
        }
        updateFavoriteStarUI()
        topBarLayout.addView(favoriteStarButton)

        // Extract Audio icon button (clean unboxed 44dp)
        audioExtractBtn = ImageView(this).apply {
            this.setImageDrawable(createMusicNoteDrawable(Color.WHITE))
            this.scaleType = ImageView.ScaleType.CENTER
            this.contentDescription = "Extract audio"
            this.background = createCircleTapDrawable()
            this.layoutParams = LinearLayout.LayoutParams(dp(44), dp(44))
            this.setOnClickListener {
                resetAutoHideTimer()
                triggerAudioExtraction()
            }
        }
        topBarLayout.addView(audioExtractBtn)

        hudOverlay.addView(topBarLayout)
    }

    private fun buildCenterTransport() {
        centerControlsRow = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.gravity = Gravity.CENTER
            }
        }

        // Previous Button (shown ONLY when playlist.size > 1)
        prevVideoBtn = ImageView(this).apply {
            this.setImageDrawable(createSkipTrackDrawable(isNext = false, color = Color.WHITE))
            this.scaleType = ImageView.ScaleType.CENTER
            this.contentDescription = "Previous video"
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.OVAL
                this.setColor(Color.parseColor("#80000000"))
            }
            this.layoutParams = LinearLayout.LayoutParams(dp(48), dp(48)).apply {
                this.rightMargin = dp(28)
            }
            this.setOnClickListener {
                resetAutoHideTimer()
                playPreviousVideo(userInitiated = true)
            }
        }
        centerControlsRow.addView(prevVideoBtn)

        // Center Play / Pause Button
        playPauseButton = ImageView(this).apply {
            this.setImageDrawable(createPauseDrawable(Color.WHITE))
            this.scaleType = ImageView.ScaleType.CENTER
            this.contentDescription = "Play or pause"
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.OVAL
                this.setColor(Color.parseColor("#99000000"))
            }
            this.layoutParams = LinearLayout.LayoutParams(dp(64), dp(64))
            this.setOnClickListener {
                if (!playerReady) return@setOnClickListener
                togglePlayback(showCenterFlash = false)
            }
        }
        centerControlsRow.addView(playPauseButton)

        // Next Button (shown ONLY when playlist.size > 1)
        nextVideoBtn = ImageView(this).apply {
            this.setImageDrawable(createSkipTrackDrawable(isNext = true, color = Color.WHITE))
            this.scaleType = ImageView.ScaleType.CENTER
            this.contentDescription = "Next video"
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.OVAL
                this.setColor(Color.parseColor("#80000000"))
            }
            this.layoutParams = LinearLayout.LayoutParams(dp(48), dp(48)).apply {
                this.leftMargin = dp(28)
            }
            this.setOnClickListener {
                resetAutoHideTimer()
                playNextVideo(userInitiated = true)
            }
        }
        centerControlsRow.addView(nextVideoBtn)

        hudOverlay.addView(centerControlsRow)
    }

    private fun updatePlaylistControlsVisibility() {
        val hasPlaylist = playlist.size > 1
        if (::prevVideoBtn.isInitialized) {
            prevVideoBtn.visibility = if (hasPlaylist) View.VISIBLE else View.GONE
        }
        if (::nextVideoBtn.isInitialized) {
            nextVideoBtn.visibility = if (hasPlaylist) View.VISIBLE else View.GONE
        }
        if (::playlistCounterTextView.isInitialized) {
            playlistCounterTextView.visibility = if (hasPlaylist) View.VISIBLE else View.GONE
            if (hasPlaylist) {
                playlistCounterTextView.text = "${currentIndex + 1} / ${playlist.size}"
            }
        }
    }

    private fun buildBottomBar() {
        bottomBarLayout = LinearLayout(this).apply {
            this.orientation = LinearLayout.VERTICAL
            this.setPadding(dp(16), dp(20), dp(16), dp(20))
            this.isClickable = true
            this.background = GradientDrawable(
                GradientDrawable.Orientation.BOTTOM_TOP,
                intArrayOf(Color.parseColor("#CC000000"), Color.TRANSPARENT)
            )
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.gravity = Gravity.BOTTOM
            }
        }

        // Floating Scrub Timestamp Preview (only visible while dragging seekbar)
        seekTooltipTextView = TextView(this).apply {
            this.text = "00:00"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            this.fontFeatureSettings = "tnum"
            this.gravity = Gravity.CENTER
            this.setPadding(dp(12), dp(5), dp(12), dp(5))
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = dp(16).toFloat()
                this.setColor(Color.parseColor("#DD181818"))
            }
            this.visibility = View.INVISIBLE
            this.layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.gravity = Gravity.CENTER_HORIZONTAL
                this.bottomMargin = dp(8)
            }
        }
        bottomBarLayout.addView(seekTooltipTextView)

        // Single Clean Seekbar Row: [Elapsed] [----o----] [Total]
        val seekRow = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
            this.layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(44)
            )
        }

        currentTimeTextView = TextView(this).apply {
            this.text = "00:00"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            this.fontFeatureSettings = "tnum"
        }
        seekRow.addView(currentTimeTextView)

        // Smooth Track (#4DFFFFFF 3dp) + Active Progress (#FF5722 3dp) + 14dp Circular Orange Thumb
        val trackBg = GradientDrawable().apply {
            this.shape = GradientDrawable.RECTANGLE
            this.cornerRadius = dp(2).toFloat()
            this.setColor(Color.parseColor("#4DFFFFFF"))
            this.setSize(-1, dp(3))
        }

        val progressFill = GradientDrawable().apply {
            this.shape = GradientDrawable.RECTANGLE
            this.cornerRadius = dp(2).toFloat()
            this.setColor(Color.parseColor(ACCENT_HEX))
            this.setSize(-1, dp(3))
        }

        val progressClip = ClipDrawable(
            progressFill,
            Gravity.START,
            ClipDrawable.HORIZONTAL
        )

        val seekProgressDrawable = LayerDrawable(arrayOf(trackBg, progressClip)).apply {
            this.setId(0, android.R.id.background)
            this.setId(1, android.R.id.progress)
        }

        val seekThumb = GradientDrawable().apply {
            this.shape = GradientDrawable.OVAL
            this.setSize(dp(14), dp(14))
            this.setColor(Color.parseColor(ACCENT_HEX))
            this.setStroke(dp(2), Color.WHITE)
        }

        seekBar = SeekBar(this).apply {
            this.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f).apply {
                this.leftMargin = dp(10)
                this.rightMargin = dp(10)
            }
            this.progressDrawable = seekProgressDrawable
            this.thumb = seekThumb
            this.splitTrack = false
            this.thumbOffset = dp(7)
            this.isEnabled = false
            this.setPadding(dp(7), 0, dp(7), 0)
            this.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                    if (!playerReady) return
                    if (fromUser) {
                        val formatted = formatTime(progress)
                        currentTimeTextView.text = formatted
                        seekTooltipTextView.text = formatted
                    }
                }

                override fun onStartTrackingTouch(sb: SeekBar?) {
                    if (!playerReady) return
                    isUserTrackingSeek = true
                    seekTooltipTextView.visibility = View.VISIBLE
                    mainHandler.removeCallbacks(hideControlsRunnable)
                }

                override fun onStopTrackingTouch(sb: SeekBar?) {
                    isUserTrackingSeek = false
                    seekTooltipTextView.visibility = View.INVISIBLE
                    if (!playerReady) return
                    sb?.let {
                        try {
                            videoView.seekTo(it.progress)
                            currentTimeTextView.text = formatTime(it.progress)
                        } catch (_: Throwable) {}
                    }
                    resetAutoHideTimer()
                }
            })
        }
        seekRow.addView(seekBar)

        totalTimeTextView = TextView(this).apply {
            this.text = "00:00"
            this.setTextColor(Color.parseColor("#B3FFFFFF"))
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            this.typeface = Typeface.SANS_SERIF
            this.fontFeatureSettings = "tnum"
        }
        seekRow.addView(totalTimeTextView)

        bottomBarLayout.addView(seekRow)
        hudOverlay.addView(bottomBarLayout)
    }

    private fun buildGestureOverlays() {
        // Left double-tap rewind feedback (-10s)
        leftSkipFeedback = LinearLayout(this).apply {
            this.orientation = LinearLayout.VERTICAL
            this.gravity = Gravity.CENTER
            this.setPadding(dp(20), dp(14), dp(20), dp(14))
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = dp(24).toFloat()
                this.setColor(Color.parseColor("#99000000"))
            }
            this.visibility = View.GONE
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.gravity = Gravity.START or Gravity.CENTER_VERTICAL
                this.leftMargin = dp(40)
            }
        }
        leftSkipArrowView = TextView(this).apply {
            this.text = "«"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 24f)
            this.typeface = Typeface.DEFAULT_BOLD
            this.gravity = Gravity.CENTER
        }
        leftSkipLabelView = TextView(this).apply {
            this.text = "10 seconds"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            this.gravity = Gravity.CENTER
        }
        leftSkipFeedback.addView(leftSkipArrowView)
        leftSkipFeedback.addView(leftSkipLabelView)
        rootContainer.addView(leftSkipFeedback)

        // Right double-tap forward feedback (+10s)
        rightSkipFeedback = LinearLayout(this).apply {
            this.orientation = LinearLayout.VERTICAL
            this.gravity = Gravity.CENTER
            this.setPadding(dp(20), dp(14), dp(20), dp(14))
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = dp(24).toFloat()
                this.setColor(Color.parseColor("#99000000"))
            }
            this.visibility = View.GONE
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.gravity = Gravity.END or Gravity.CENTER_VERTICAL
                this.rightMargin = dp(40)
            }
        }
        rightSkipArrowView = TextView(this).apply {
            this.text = "»"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 24f)
            this.typeface = Typeface.DEFAULT_BOLD
            this.gravity = Gravity.CENTER
        }
        rightSkipLabelView = TextView(this).apply {
            this.text = "10 seconds"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            this.gravity = Gravity.CENTER
        }
        rightSkipFeedback.addView(rightSkipArrowView)
        rightSkipFeedback.addView(rightSkipLabelView)
        rootContainer.addView(rightSkipFeedback)

        // Subtle Center Flash View (used if toggled via PiP or external event)
        centerFlashView = ImageView(this).apply {
            this.scaleType = ImageView.ScaleType.CENTER
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.OVAL
                this.setColor(Color.parseColor("#99000000"))
            }
            this.visibility = View.GONE
            val size = dp(64)
            this.layoutParams = FrameLayout.LayoutParams(size, size).apply {
                this.gravity = Gravity.CENTER
            }
        }
        rootContainer.addView(centerFlashView)

        // Clean Toast Banner (used for Favorites / Playlist status)
        toastBannerView = TextView(this).apply {
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            this.gravity = Gravity.CENTER
            this.setPadding(dp(16), dp(8), dp(16), dp(8))
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = dp(20).toFloat()
                this.setColor(Color.parseColor("#DD181818"))
            }
            this.visibility = View.GONE
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
                this.topMargin = dp(76)
            }
        }
        rootContainer.addView(toastBannerView)

        // First-time Swipe Hint (only for multi-video playlists)
        swipeHintOverlay = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
            this.setPadding(dp(16), dp(8), dp(16), dp(8))
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = dp(20).toFloat()
                this.setColor(Color.parseColor("#CC141414"))
            }
            this.visibility = View.GONE
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
                this.bottomMargin = dp(86)
            }
        }
        val hintText = TextView(this).apply {
            this.text = "Swipe left or right for next video"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            this.typeface = Typeface.SANS_SERIF
        }
        swipeHintOverlay.addView(hintText)
        rootContainer.addView(swipeHintOverlay)

        // Brightness & Volume Gesture HUD
        gestureHudCard = LinearLayout(this).apply {
            this.orientation = LinearLayout.VERTICAL
            this.gravity = Gravity.CENTER
            this.setPadding(dp(16), dp(12), dp(16), dp(12))
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = dp(14).toFloat()
                this.setColor(Color.parseColor("#CC141414"))
            }
            this.visibility = View.GONE
            this.layoutParams = FrameLayout.LayoutParams(dp(110), dp(82)).apply {
                this.gravity = Gravity.CENTER
            }
        }

        gestureHudIcon = TextView(this).apply {
            this.text = "☀"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            this.gravity = Gravity.CENTER
        }
        gestureHudCard.addView(gestureHudIcon)

        gestureHudValue = TextView(this).apply {
            this.text = "100%"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            this.fontFeatureSettings = "tnum"
            this.gravity = Gravity.CENTER
            this.setPadding(0, dp(4), 0, dp(6))
        }
        gestureHudCard.addView(gestureHudValue)

        val progressTrack = FrameLayout(this).apply {
            this.layoutParams = LinearLayout.LayoutParams(dp(72), dp(4))
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = dp(2).toFloat()
                this.setColor(Color.parseColor("#33FFFFFF"))
            }
        }
        gestureHudProgress = View(this).apply {
            this.layoutParams = FrameLayout.LayoutParams(dp(72), dp(4))
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = dp(2).toFloat()
                this.setColor(Color.parseColor(ACCENT_HEX))
            }
        }
        progressTrack.addView(gestureHudProgress)
        gestureHudCard.addView(progressTrack)

        rootContainer.addView(gestureHudCard)
    }

    private fun buildErrorOverlay() {
        errorOverlay = LinearLayout(this).apply {
            this.orientation = LinearLayout.VERTICAL
            this.gravity = Gravity.CENTER
            this.setPadding(dp(28), dp(28), dp(28), dp(28))
            this.setBackgroundColor(Color.BLACK)
            this.visibility = View.GONE
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }

        val errTitle = TextView(this).apply {
            this.text = "Unable to play video"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            this.gravity = Gravity.CENTER
            this.setPadding(0, 0, 0, dp(8))
        }
        errorOverlay.addView(errTitle)

        val errDesc = TextView(this).apply {
            this.text = "This file may have been moved, deleted, or cannot be read."
            this.setTextColor(Color.parseColor("#9CA3AF"))
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            this.typeface = Typeface.SANS_SERIF
            this.gravity = Gravity.CENTER
            this.setPadding(dp(12), 0, dp(12), dp(24))
        }
        errorOverlay.addView(errDesc)

        val backBtn = TextView(this).apply {
            this.text = "Go back"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            this.gravity = Gravity.CENTER
            this.setPadding(dp(24), dp(12), dp(24), dp(12))
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = dp(24).toFloat()
                this.setColor(Color.parseColor(ACCENT_HEX))
            }
            this.setOnClickListener {
                finish()
            }
        }
        errorOverlay.addView(backBtn)
    }

    private fun setupGestures() {
        gestureDetector = GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent): Boolean = true

            override fun onSingleTapUp(e: MotionEvent): Boolean {
                val now = System.currentTimeMillis()
                val width = touchOverlay.width.coerceAtLeast(1)
                val side = if (e.x < width / 2f) -1 else 1
                // Chain rapid consecutive taps within 650ms on the same side as extra +/-10s skips
                if (now - lastDoubleTapSkipTime < 650L && side == lastDoubleTapSide && playerReady) {
                    suppressNextSingleTapConfirmed = true
                    performDoubleTapSkip(side)
                    return true
                }
                suppressNextSingleTapConfirmed = false
                return false
            }

            override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
                if (suppressNextSingleTapConfirmed) {
                    suppressNextSingleTapConfirmed = false
                    return true
                }
                toggleControls()
                return true
            }

            override fun onDoubleTap(e: MotionEvent): Boolean {
                if (!playerReady) return true
                suppressNextSingleTapConfirmed = false
                val width = touchOverlay.width.coerceAtLeast(1)
                val side = if (e.x < width / 2f) -1 else 1
                performDoubleTapSkip(side)
                return true
            }

            override fun onFling(
                e1: MotionEvent?,
                e2: MotionEvent,
                velocityX: Float,
                velocityY: Float
            ): Boolean {
                if (e1 == null || playlist.size <= 1) return false
                val diffX = e2.x - e1.x
                val diffY = e2.y - e1.y
                if (Math.abs(diffX) > Math.abs(diffY) && Math.abs(diffX) > dp(56) && Math.abs(velocityX) > 350) {
                    dismissSwipeHint()
                    if (diffX < 0) {
                        playNextVideo(userInitiated = true)
                    } else {
                        playPreviousVideo(userInitiated = true)
                    }
                    return true
                }
                return false
            }
        })

        touchOverlay.setOnTouchListener { _, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    touchDownX = event.x
                    touchDownY = event.y
                    activeTouchMode = TouchMode.NONE
                    initialBrightness = window.attributes.screenBrightness
                    if (initialBrightness < 0f) initialBrightness = 0.5f
                    initialVolume = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC)
                    gestureDetector.onTouchEvent(event)
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = event.x - touchDownX
                    val dy = event.y - touchDownY

                    if (activeTouchMode == TouchMode.NONE && Math.hypot(dx.toDouble(), dy.toDouble()) > touchSlop) {
                        if (Math.abs(dy) > Math.abs(dx)) {
                            if (gesturesEnabled) {
                                activeTouchMode = if (touchDownX < touchOverlay.width / 2f) {
                                    TouchMode.VERTICAL_BRIGHTNESS
                                } else {
                                    TouchMode.VERTICAL_VOLUME
                                }
                            }
                        } else {
                            activeTouchMode = TouchMode.HORIZONTAL_FLING
                        }
                    }

                    when (activeTouchMode) {
                        TouchMode.VERTICAL_BRIGHTNESS -> {
                            val height = touchOverlay.height.toFloat().coerceAtLeast(1f)
                            val deltaY = touchDownY - event.y
                            val newB = (initialBrightness + (deltaY / height)).coerceIn(0.01f, 1.0f)
                            val lp = window.attributes
                            lp.screenBrightness = newB
                            window.attributes = lp
                            showGestureHud("☀", (newB * 100).toInt())
                            true
                        }
                        TouchMode.VERTICAL_VOLUME -> {
                            val height = touchOverlay.height.toFloat().coerceAtLeast(1f)
                            val deltaY = touchDownY - event.y
                            val maxVol = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
                            val stepChange = ((deltaY / height) * maxVol).toInt()
                            val newVol = (initialVolume + stepChange).coerceIn(0, maxVol)
                            audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, newVol, 0)
                            showGestureHud("🔊", (newVol * 100 / maxVol))
                            true
                        }
                        else -> {
                            gestureDetector.onTouchEvent(event)
                            true
                        }
                    }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (activeTouchMode == TouchMode.VERTICAL_BRIGHTNESS || activeTouchMode == TouchMode.VERTICAL_VOLUME) {
                        mainHandler.removeCallbacks(hideGestureHudRunnable)
                        mainHandler.postDelayed(hideGestureHudRunnable, 1000)
                    } else {
                        gestureDetector.onTouchEvent(event)
                    }
                    activeTouchMode = TouchMode.NONE
                    true
                }
                else -> {
                    gestureDetector.onTouchEvent(event)
                    true
                }
            }
        }
    }

    private fun performDoubleTapSkip(side: Int) {
        val now = System.currentTimeMillis()
        if (side == lastDoubleTapSide && now - lastDoubleTapSkipTime < 800L) {
            accumulatedSkipSeconds += 10
        } else {
            accumulatedSkipSeconds = 10
        }
        lastDoubleTapSide = side
        lastDoubleTapSkipTime = now

        val current = try { videoView.currentPosition } catch (_: Throwable) { 0 }
        val total = try { videoView.duration } catch (_: Throwable) { 0 }

        val target = if (side < 0) {
            (current - 10000).coerceAtLeast(0)
        } else {
            if (total > 0) (current + 10000).coerceAtMost(total) else current + 10000
        }

        try {
            videoView.seekTo(target)
            if (total > 0) {
                seekBar.max = total
                seekBar.progress = target
                currentTimeTextView.text = formatTime(target)
            }
        } catch (_: Throwable) {}

        if (side < 0) {
            showSkipFeedback(
                container = leftSkipFeedback,
                arrowView = leftSkipArrowView,
                labelView = leftSkipLabelView,
                labelText = "-${accumulatedSkipSeconds}s",
                shiftX = -dp(6).toFloat(),
                hideRunnable = hideLeftSkipRunnable
            )
            mainHandler.removeCallbacks(hideRightSkipRunnable)
            rightSkipFeedback.visibility = View.GONE
        } else {
            showSkipFeedback(
                container = rightSkipFeedback,
                arrowView = rightSkipArrowView,
                labelView = rightSkipLabelView,
                labelText = "+${accumulatedSkipSeconds}s",
                shiftX = dp(6).toFloat(),
                hideRunnable = hideRightSkipRunnable
            )
            mainHandler.removeCallbacks(hideLeftSkipRunnable)
            leftSkipFeedback.visibility = View.GONE
        }

        if (isControlsVisible) {
            resetAutoHideTimer()
        }
    }

    private fun showSkipFeedback(
        container: LinearLayout,
        arrowView: TextView,
        labelView: TextView,
        labelText: String,
        shiftX: Float,
        hideRunnable: Runnable
    ) {
        mainHandler.removeCallbacks(hideRunnable)
        labelView.text = labelText
        container.animate().cancel()
        container.visibility = View.VISIBLE
        container.alpha = 0.85f
        container.scaleX = 0.92f
        container.scaleY = 0.92f
        container.animate()
            .alpha(1f)
            .scaleX(1f)
            .scaleY(1f)
            .setDuration(130)
            .setInterpolator(DecelerateInterpolator())
            .start()

        arrowView.animate().cancel()
        arrowView.translationX = 0f
        arrowView.animate()
            .translationX(shiftX)
            .setDuration(140)
            .withEndAction {
                arrowView.animate().translationX(0f).setDuration(140).start()
            }
            .start()

        mainHandler.postDelayed(hideRunnable, 650)
    }

    private fun flashCenterIcon(isPlayingNow: Boolean) {
        centerFlashView.setImageDrawable(
            if (isPlayingNow) createPauseDrawable(Color.WHITE) else createPlayDrawable(Color.WHITE)
        )
        centerFlashView.animate().cancel()
        centerFlashView.visibility = View.VISIBLE
        centerFlashView.alpha = 1f
        centerFlashView.scaleX = 0.9f
        centerFlashView.scaleY = 0.9f
        centerFlashView.animate()
            .alpha(0f)
            .scaleX(1.1f)
            .scaleY(1.1f)
            .setDuration(420)
            .withEndAction { centerFlashView.visibility = View.GONE }
            .start()
    }

    private fun showToastBanner(text: String) {
        mainHandler.removeCallbacks(hideToastBannerRunnable)
        toastBannerView.text = text
        toastBannerView.animate().cancel()
        toastBannerView.visibility = View.VISIBLE
        toastBannerView.alpha = 1f
        mainHandler.postDelayed(hideToastBannerRunnable, 1600)
    }

    private fun showGestureHud(icon: String, percent: Int) {
        mainHandler.removeCallbacks(hideGestureHudRunnable)
        gestureHudIcon.text = icon
        gestureHudValue.text = "$percent%"
        val totalWidth = dp(72)
        val fillWidth = (totalWidth * (percent.coerceIn(0, 100) / 100f)).toInt()
        val lp = gestureHudProgress.layoutParams as FrameLayout.LayoutParams
        lp.width = fillWidth
        gestureHudProgress.layoutParams = lp

        gestureHudCard.animate().cancel()
        gestureHudCard.visibility = View.VISIBLE
        gestureHudCard.alpha = 1f
    }

    private fun checkAndShowSwipeHint() {
        val prefs = getSharedPreferences(PREFS_PLAYER_UI, Context.MODE_PRIVATE)
        val shown = prefs.getBoolean(KEY_SWIPE_HINT_SHOWN, false)
        if (!shown && playlist.size > 1) {
            swipeHintOverlay.visibility = View.VISIBLE
            swipeHintOverlay.alpha = 0f
            swipeHintOverlay.animate().alpha(1f).setDuration(300).start()
            mainHandler.postDelayed(hideSwipeHintRunnable, 3500)
        }
    }

    private fun dismissSwipeHint() {
        mainHandler.removeCallbacks(hideSwipeHintRunnable)
        if (swipeHintOverlay.visibility == View.VISIBLE) {
            swipeHintOverlay.animate().alpha(0f).setDuration(250).withEndAction {
                swipeHintOverlay.visibility = View.GONE
            }.start()
            getSharedPreferences(PREFS_PLAYER_UI, Context.MODE_PRIVATE)
                .edit()
                .apply {
                    putBoolean(KEY_SWIPE_HINT_SHOWN, true)
                    apply()
                }
        }
    }

    private fun getCurrentMediaKey(): String {
        val current = playlist.getOrNull(currentIndex) ?: return ""
        var name = current.fileName ?: ""
        var sz = current.size
        if (name.isBlank() || sz <= 0L) {
            try {
                val uri = Uri.parse(current.uri)
                contentResolver.query(
                    uri,
                    arrayOf(MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.SIZE),
                    null,
                    null,
                    null
                )?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val nIdx = cursor.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                        val sIdx = cursor.getColumnIndex(MediaStore.MediaColumns.SIZE)
                        if (nIdx >= 0 && name.isBlank()) name = cursor.getString(nIdx) ?: ""
                        if (sIdx >= 0 && sz <= 0L) sz = cursor.getLong(sIdx)
                    }
                }
            } catch (_: Exception) {}
        }
        if (name.isBlank()) name = current.title
        return "${name}_$sz"
    }

    private fun updateFavoriteStarUI() {
        if (!::favoriteStarButton.isInitialized) return
        val key = getCurrentMediaKey()
        val isFav = if (key.isNotBlank()) VideoDownloaderPlugin.isFavorite(this, key) else false
        favoriteStarButton.setImageDrawable(
            createStarDrawable(
                filled = isFav,
                color = if (isFav) Color.parseColor(ACCENT_HEX) else Color.WHITE
            )
        )
    }

    private fun toggleCurrentFavorite() {
        val key = getCurrentMediaKey()
        if (key.isBlank()) return
        val newState = VideoDownloaderPlugin.toggleFavorite(this, key)
        updateFavoriteStarUI()
        showToastBanner(if (newState) "Added to Favorites" else "Removed from Favorites")
    }

    private fun loadVideoAtCurrentIndex(animate: Boolean = false, slideLeft: Boolean = true) {
        try {
            if (isFinishing || isDestroyed) return
            if (playlist.isEmpty()) {
                finish()
                return
            }

            currentIndex = currentIndex.coerceIn(0, playlist.size - 1)
            playerReady = false
            videoW = 0
            videoH = 0

            try { saveCurrentPlaybackPosition() } catch (t: Throwable) { recordCrash(this, t) }
            try { videoView.stopPlayback() } catch (t: Throwable) { recordCrash(this, t) }

            try {
                mainHandler.removeCallbacks(updateProgressRunnable)
                seekBar.isEnabled = false
                seekBar.progress = 0
                currentTimeTextView.text = "00:00"
                totalTimeTextView.text = "00:00"
            } catch (_: Throwable) {}

            val item = playlist[currentIndex]
            currentVideoUri = try { Uri.parse(item.uri) } catch (_: Throwable) { null }
            currentVideoTitle = item.title

            titleTextView.text = currentVideoTitle
            updatePlaylistControlsVisibility()
            updateFavoriteStarUI()

            if (animate) {
                val width = rootContainer.width.toFloat().coerceAtLeast(600f)
                val exitTranslation = if (slideLeft) -width else width
                val enterTranslation = if (slideLeft) width else -width

                videoContentContainer.animate()
                    .translationX(exitTranslation)
                    .alpha(0.3f)
                    .setDuration(150)
                    .withEndAction {
                        try {
                            if (!isFinishing && !isDestroyed) {
                                prepareAndStartVideo(item)
                                videoContentContainer.translationX = enterTranslation
                                videoContentContainer.animate()
                                    .translationX(0f)
                                    .alpha(1f)
                                    .setDuration(200)
                                    .start()
                            }
                        } catch (t: Throwable) {
                            recordCrash(this, t)
                            handleLoadFailure(t)
                        }
                    }
                    .start()
            } else {
                prepareAndStartVideo(item)
            }
        } catch (t: Throwable) {
            recordCrash(this, t)
            handleLoadFailure(t)
        }
    }

    private fun prepareAndStartVideo(item: PlaylistItem) {
        try {
            if (isFinishing || isDestroyed) return
            errorOverlay.visibility = View.GONE
            loadingSpinner.visibility = View.VISIBLE

            playerReady = false
            videoW = 0
            videoH = 0

            try { videoView.stopPlayback() } catch (_: Throwable) {}
            loadThumbnailIntoPlaceholder(item.uri)

            val parsedUri = Uri.parse(item.uri)
            videoView.setVideoURI(parsedUri)

            videoView.setOnPreparedListener { mp ->
                try {
                    if (isFinishing || isDestroyed) return@setOnPreparedListener
                    consecutiveLoadFailures = 0
                    mediaPlayer = mp
                    loadingSpinner.visibility = View.GONE

                    val w = try { mp.videoWidth } catch (_: Throwable) { 0 }
                    val h = try { mp.videoHeight } catch (_: Throwable) { 0 }
                    videoW = w
                    videoH = h
                    playerReady = true
                    seekBar.isEnabled = true

                    mp.setOnVideoSizeChangedListener { _, newW, newH ->
                        try {
                            if (newW > 0 && newH > 0) {
                                videoW = newW
                                videoH = newH
                                applyVideoSizing()
                            }
                        } catch (t: Throwable) {
                            recordCrash(this@VideoPlayerActivity, t)
                        }
                    }

                    mp.setOnInfoListener { _, what, _ ->
                        when (what) {
                            MediaPlayer.MEDIA_INFO_BUFFERING_START -> {
                                loadingSpinner.visibility = View.VISIBLE
                            }
                            MediaPlayer.MEDIA_INFO_BUFFERING_END,
                            MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START -> {
                                loadingSpinner.visibility = View.GONE
                            }
                        }
                        false
                    }

                    mp.setOnSeekCompleteListener {
                        try {
                            if (!isUserTrackingSeek && playerReady) {
                                val pos = videoView.currentPosition
                                seekBar.progress = pos
                                currentTimeTextView.text = formatTime(pos)
                            }
                        } catch (_: Throwable) {}
                    }

                    applyDefaultPlaybackSpeed()
                    applyVideoSizing()

                    val duration = try { videoView.duration } catch (_: Throwable) { 0 }
                    if (duration > 0) {
                        seekBar.max = duration
                        totalTimeTextView.text = formatTime(duration)
                    }

                    if (resumePlaybackEnabled && item.uri.isNotBlank()) {
                        val prefs = getSharedPreferences(PREFS_PLAYBACK, Context.MODE_PRIVATE)
                        val savedPos = prefs.getInt(item.uri, 0)
                        if (savedPos > 1000 && duration > 0 && savedPos < duration - 3000) {
                            try {
                                videoView.seekTo(savedPos)
                                seekBar.progress = savedPos
                                currentTimeTextView.text = formatTime(savedPos)
                            } catch (_: Throwable) {}
                        }
                    }

                    try {
                        videoView.start()
                        updatePlayPauseIcon(isPlaying = true)
                    } catch (_: Throwable) {}

                    try {
                        thumbnailImageView.animate().alpha(0f).setDuration(220).withEndAction {
                            thumbnailImageView.visibility = View.GONE
                        }.start()
                    } catch (_: Throwable) {}

                    mainHandler.removeCallbacks(updateProgressRunnable)
                    mainHandler.post(updateProgressRunnable)
                    scheduleControlsAutoHide()
                } catch (t: Throwable) {
                    playerReady = false
                    loadingSpinner.visibility = View.GONE
                    recordCrash(this, t)
                    handleLoadFailure(t)
                }
            }

            videoView.setOnCompletionListener {
                try {
                    handleVideoCompletion()
                } catch (t: Throwable) {
                    recordCrash(this, t)
                }
            }

            videoView.setOnErrorListener { _, what, extra ->
                playerReady = false
                loadingSpinner.visibility = View.GONE
                recordCrash(this, RuntimeException("VideoView error what=$what extra=$extra on uri=${item.uri}"))
                handleLoadFailure()
                true
            }
        } catch (t: Throwable) {
            loadingSpinner.visibility = View.GONE
            recordCrash(this, t)
            handleLoadFailure(t)
        }
    }

    private fun handleLoadFailure(t: Throwable? = null) {
        if (t != null) {
            recordCrash(this, t)
        }
        mainHandler.post {
            try {
                if (isFinishing || isDestroyed) return@post
                consecutiveLoadFailures++
                if (consecutiveLoadFailures <= 3 && playlist.size > 1) {
                    mainHandler.postDelayed({
                        try {
                            if (!isFinishing && !isDestroyed) {
                                playNextVideo(userInitiated = false)
                            }
                        } catch (e: Throwable) {
                            recordCrash(this, e)
                            showErrorScreen()
                        }
                    }, 400L)
                } else {
                    consecutiveLoadFailures = 0
                    showErrorScreen()
                }
            } catch (e: Throwable) {
                recordCrash(this, e)
            }
        }
    }

    private fun showErrorScreen() {
        mainHandler.post {
            try {
                if (isFinishing || isDestroyed) return@post
                loadingSpinner.visibility = View.GONE
                thumbnailImageView.visibility = View.GONE
                errorOverlay.visibility = View.VISIBLE
                showControls()
            } catch (_: Throwable) {}
        }
    }

    private fun loadThumbnailIntoPlaceholder(uriStr: String?) {
        if (uriStr.isNullOrBlank()) {
            try {
                thumbnailImageView.setImageDrawable(null)
                thumbnailImageView.visibility = View.GONE
            } catch (_: Throwable) {}
            return
        }

        try {
            thumbnailImageView.alpha = 1f
            thumbnailImageView.visibility = View.VISIBLE
        } catch (_: Throwable) {}

        Thread {
            try {
                val uri = Uri.parse(uriStr)
                val bm: android.graphics.Bitmap? = if (uri.scheme == "file") {
                    val path = uri.path
                    if (!path.isNullOrBlank()) {
                        val mmr = android.media.MediaMetadataRetriever()
                        try {
                            mmr.setDataSource(path)
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                                mmr.getScaledFrameAtTime(-1L, android.media.MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 512, 512)
                            } else {
                                mmr.getFrameAtTime(-1L, android.media.MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                            }
                        } catch (_: Throwable) {
                            null
                        } finally {
                            try { mmr.release() } catch (_: Throwable) {}
                        }
                    } else {
                        null
                    }
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    contentResolver.loadThumbnail(uri, android.util.Size(512, 512), null)
                } else {
                    null
                }
                mainHandler.post {
                    try {
                        if (!isFinishing && !isDestroyed) {
                            if (bm != null) {
                                thumbnailImageView.setImageBitmap(bm)
                            } else {
                                thumbnailImageView.setImageDrawable(null)
                            }
                        }
                    } catch (_: Throwable) {}
                }
            } catch (_: Throwable) {
                mainHandler.post {
                    try { thumbnailImageView.setImageDrawable(null) } catch (_: Throwable) {}
                }
            }
        }.start()
    }

    private fun handleVideoCompletion() {
        try {
            currentVideoUri?.toString()?.let { uriStr ->
                if (uriStr.isNotBlank()) {
                    getSharedPreferences(PREFS_PLAYBACK, Context.MODE_PRIVATE)
                        .edit()
                        .apply {
                            remove(uriStr)
                            apply()
                        }
                }
            }

            when (currentRepeatMode) {
                "one" -> {
                    if (playerReady) {
                        try { videoView.seekTo(0) } catch (_: Throwable) {}
                        try { videoView.start() } catch (_: Throwable) {}
                        updatePlayPauseIcon(isPlaying = true)
                    }
                }
                "all" -> {
                    if (currentIndex < playlist.size - 1) {
                        playNextVideo(userInitiated = false)
                    } else {
                        currentIndex = 0
                        loadVideoAtCurrentIndex(animate = true, slideLeft = true)
                    }
                }
                else -> {
                    if (autoPlayNext && currentIndex < playlist.size - 1) {
                        playNextVideo(userInitiated = false)
                    } else {
                        updatePlayPauseIcon(isPlaying = false)
                        showControls()
                    }
                }
            }
        } catch (t: Throwable) {
            recordCrash(this, t)
        }
    }

    private fun playNextVideo(userInitiated: Boolean) {
        try {
            if (playlist.size <= 1) return
            if (currentIndex < playlist.size - 1) {
                currentIndex++
                loadVideoAtCurrentIndex(animate = true, slideLeft = true)
            } else if (userInitiated || currentRepeatMode == "all") {
                currentIndex = 0
                loadVideoAtCurrentIndex(animate = true, slideLeft = true)
            } else {
                showControls()
            }
        } catch (t: Throwable) {
            recordCrash(this, t)
            handleLoadFailure(t)
        }
    }

    private fun playPreviousVideo(userInitiated: Boolean) {
        try {
            if (playlist.size <= 1) return
            if (currentIndex > 0) {
                currentIndex--
                loadVideoAtCurrentIndex(animate = true, slideLeft = false)
            } else if (userInitiated) {
                currentIndex = playlist.size - 1
                loadVideoAtCurrentIndex(animate = true, slideLeft = false)
            }
        } catch (t: Throwable) {
            recordCrash(this, t)
            handleLoadFailure(t)
        }
    }

    private fun togglePlayback(showCenterFlash: Boolean = false) {
        if (!playerReady) return
        val isPlaying = try { videoView.isPlaying } catch (_: Throwable) { false }
        if (isPlaying) {
            try { videoView.pause() } catch (_: Throwable) {}
            updatePlayPauseIcon(isPlaying = false)
            mainHandler.removeCallbacks(hideControlsRunnable)
            if (!isControlsVisible) {
                showControls()
            }
            if (showCenterFlash) flashCenterIcon(isPlayingNow = false)
        } else {
            val total = try { videoView.duration } catch (_: Throwable) { 0 }
            val current = try { videoView.currentPosition } catch (_: Throwable) { 0 }
            if (total > 0 && current >= total - 500) {
                try { videoView.seekTo(0) } catch (_: Throwable) {}
            }
            try { videoView.start() } catch (_: Throwable) {}
            updatePlayPauseIcon(isPlaying = true)
            if (showCenterFlash) flashCenterIcon(isPlayingNow = true)
            scheduleControlsAutoHide()
        }
        updatePipActions()
    }

    private fun updatePlayPauseIcon(isPlaying: Boolean) {
        if (!::playPauseButton.isInitialized) return
        playPauseButton.setImageDrawable(
            if (isPlaying) createPauseDrawable(Color.WHITE) else createPlayDrawable(Color.WHITE)
        )
    }

    private fun applyDefaultPlaybackSpeed() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && defaultSpeedFactor != 1.0f) {
            try {
                mediaPlayer?.let { mp ->
                    val params = mp.playbackParams
                    params.speed = defaultSpeedFactor
                    mp.playbackParams = params
                }
            } catch (_: Exception) {}
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        rootContainer.post {
            applyVideoSizing()
            hudOverlay.requestApplyInsets()
        }
    }

    private fun toggleControls() {
        if (isControlsVisible) {
            hideControls()
        } else {
            showControls()
        }
    }

    private fun showControls() {
        isControlsVisible = true
        hudOverlay.animate().cancel()
        hudOverlay.visibility = View.VISIBLE
        hudOverlay.alpha = 0f
        hudOverlay.animate()
            .alpha(1f)
            .setDuration(160)
            .start()
        scheduleControlsAutoHide()
    }

    private fun hideControls() {
        val isPlaying = try { playerReady && videoView.isPlaying } catch (_: Throwable) { false }
        if (!isPlaying || isUserTrackingSeek) return
        isControlsVisible = false
        mainHandler.removeCallbacks(hideControlsRunnable)
        hudOverlay.animate().cancel()
        hudOverlay.animate()
            .alpha(0f)
            .setDuration(180)
            .withEndAction {
                if (!isControlsVisible) {
                    hudOverlay.visibility = View.GONE
                }
            }
            .start()
        hideSystemUI()
    }

    private fun hideSystemUI() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                window.insetsController?.let { controller ->
                    controller.hide(WindowInsets.Type.systemBars())
                    controller.systemBarsBehavior =
                        WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                }
            } else {
                @Suppress("DEPRECATION")
                window.decorView.systemUiVisibility = (
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                        or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        or View.SYSTEM_UI_FLAG_FULLSCREEN
                    )
            }
        } catch (_: Throwable) {}
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            hideSystemUI()
        }
    }

    private fun resetAutoHideTimer() {
        mainHandler.removeCallbacks(hideControlsRunnable)
        scheduleControlsAutoHide()
    }

    private fun scheduleControlsAutoHide() {
        mainHandler.removeCallbacks(hideControlsRunnable)
        val isPlaying = try { playerReady && videoView.isPlaying } catch (_: Throwable) { false }
        if (isPlaying && !isUserTrackingSeek) {
            mainHandler.postDelayed(hideControlsRunnable, CONTROLS_HIDE_DELAY_MS)
        }
    }

    private fun formatTime(millis: Int): String {
        val totalSecs = (millis / 1000).coerceAtLeast(0)
        val hours = totalSecs / 3600
        val mins = (totalSecs % 3600) / 60
        val secs = totalSecs % 60
        return if (hours > 0) {
            String.format(Locale.US, "%d:%02d:%02d", hours, mins, secs)
        } else {
            String.format(Locale.US, "%02d:%02d", mins, secs)
        }
    }

    private fun saveCurrentPlaybackPosition() {
        try {
            if (!playerReady) return
            val uriStr = currentVideoUri?.toString() ?: ""
            if (uriStr.isNotBlank()) {
                val current = try { videoView.currentPosition } catch (_: Throwable) { 0 }
                val total = try { videoView.duration } catch (_: Throwable) { 0 }
                val prefs = getSharedPreferences(PREFS_PLAYBACK, Context.MODE_PRIVATE)
                prefs.edit().apply {
                    if (total > 0 && current < total - 2000 && current > 1000) {
                        putInt(uriStr, current)
                    } else if (total > 0 && current >= total - 2000) {
                        remove(uriStr)
                    }
                    apply()
                }
            }
        } catch (_: Throwable) {}
    }

    // ==================== VECTOR DRAWABLE HELPERS ====================
    private fun createCircleTapDrawable(): GradientDrawable {
        return GradientDrawable().apply {
            this.shape = GradientDrawable.OVAL
            this.setColor(Color.parseColor("#33000000"))
        }
    }

    private fun createBackArrowDrawable(color: Int): Drawable {
        val s = dp(24)
        return object : Drawable() {
            private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                this.color = color
                this.style = Paint.Style.STROKE
                this.strokeWidth = dp(2).toFloat()
                this.strokeCap = Paint.Cap.ROUND
                this.strokeJoin = Paint.Join.ROUND
            }
            override fun getIntrinsicWidth(): Int = s
            override fun getIntrinsicHeight(): Int = s
            override fun draw(canvas: Canvas) {
                val cx = bounds.exactCenterX()
                val cy = bounds.exactCenterY()
                val d = dp(6).toFloat()
                val path = Path().apply {
                    moveTo(cx + d * 1.1f, cy)
                    lineTo(cx - d, cy)
                    moveTo(cx - d * 0.2f, cy - d * 0.85f)
                    lineTo(cx - d, cy)
                    lineTo(cx - d * 0.2f, cy + d * 0.85f)
                }
                canvas.drawPath(path, paint)
            }
            override fun setAlpha(alpha: Int) { paint.alpha = alpha }
            override fun setColorFilter(colorFilter: ColorFilter?) { paint.colorFilter = colorFilter }
            @Deprecated("Deprecated in Java")
            override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
        }
    }

    private fun createPlayDrawable(color: Int): Drawable {
        val s = dp(28)
        return object : Drawable() {
            private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                this.color = color
                this.style = Paint.Style.FILL
            }
            override fun getIntrinsicWidth(): Int = s
            override fun getIntrinsicHeight(): Int = s
            override fun draw(canvas: Canvas) {
                val cx = bounds.exactCenterX()
                val cy = bounds.exactCenterY()
                val r = dp(10).toFloat()
                val path = Path().apply {
                    moveTo(cx - r * 0.65f, cy - r)
                    lineTo(cx + r * 0.95f, cy)
                    lineTo(cx - r * 0.65f, cy + r)
                    close()
                }
                canvas.drawPath(path, paint)
            }
            override fun setAlpha(alpha: Int) { paint.alpha = alpha }
            override fun setColorFilter(colorFilter: ColorFilter?) { paint.colorFilter = colorFilter }
            @Deprecated("Deprecated in Java")
            override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
        }
    }

    private fun createPauseDrawable(color: Int): Drawable {
        val s = dp(28)
        return object : Drawable() {
            private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                this.color = color
                this.style = Paint.Style.FILL
            }
            override fun getIntrinsicWidth(): Int = s
            override fun getIntrinsicHeight(): Int = s
            override fun draw(canvas: Canvas) {
                val cx = bounds.exactCenterX()
                val cy = bounds.exactCenterY()
                val barW = dp(4).toFloat()
                val barH = dp(18).toFloat()
                val gap = dp(5).toFloat()
                val radius = dp(2).toFloat()
                canvas.drawRoundRect(
                    cx - gap / 2f - barW,
                    cy - barH / 2f,
                    cx - gap / 2f,
                    cy + barH / 2f,
                    radius,
                    radius,
                    paint
                )
                canvas.drawRoundRect(
                    cx + gap / 2f,
                    cy - barH / 2f,
                    cx + gap / 2f + barW,
                    cy + barH / 2f,
                    radius,
                    radius,
                    paint
                )
            }
            override fun setAlpha(alpha: Int) { paint.alpha = alpha }
            override fun setColorFilter(colorFilter: ColorFilter?) { paint.colorFilter = colorFilter }
            @Deprecated("Deprecated in Java")
            override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
        }
    }

    private fun createSkipTrackDrawable(isNext: Boolean, color: Int): Drawable {
        val s = dp(22)
        return object : Drawable() {
            private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                this.color = color
                this.style = Paint.Style.FILL
            }
            override fun getIntrinsicWidth(): Int = s
            override fun getIntrinsicHeight(): Int = s
            override fun draw(canvas: Canvas) {
                val cx = bounds.exactCenterX()
                val cy = bounds.exactCenterY()
                val h = dp(7).toFloat()
                val barW = dp(3).toFloat()
                if (isNext) {
                    val tri = Path().apply {
                        moveTo(cx - h, cy - h)
                        lineTo(cx + h * 0.4f, cy)
                        lineTo(cx - h, cy + h)
                        close()
                    }
                    canvas.drawPath(tri, paint)
                    canvas.drawRect(cx + h * 0.55f, cy - h, cx + h * 0.55f + barW, cy + h, paint)
                } else {
                    canvas.drawRect(cx - h * 0.55f - barW, cy - h, cx - h * 0.55f, cy + h, paint)
                    val tri = Path().apply {
                        moveTo(cx + h, cy - h)
                        lineTo(cx - h * 0.4f, cy)
                        lineTo(cx + h, cy + h)
                        close()
                    }
                    canvas.drawPath(tri, paint)
                }
            }
            override fun setAlpha(alpha: Int) { paint.alpha = alpha }
            override fun setColorFilter(colorFilter: ColorFilter?) { paint.colorFilter = colorFilter }
            @Deprecated("Deprecated in Java")
            override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
        }
    }

    private fun createStarDrawable(filled: Boolean, color: Int): Drawable {
        val s = dp(22)
        return object : Drawable() {
            private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                this.color = color
                this.style = if (filled) Paint.Style.FILL else Paint.Style.STROKE
                this.strokeWidth = dp(2).toFloat() * 0.85f
                this.strokeJoin = Paint.Join.ROUND
            }
            override fun getIntrinsicWidth(): Int = s
            override fun getIntrinsicHeight(): Int = s
            override fun draw(canvas: Canvas) {
                val cx = bounds.exactCenterX()
                val cy = bounds.exactCenterY()
                val outerR = dp(9).toFloat()
                val innerR = dp(4).toFloat()
                val path = Path()
                for (i in 0 until 10) {
                    val angle = Math.toRadians((-90 + i * 36).toDouble())
                    val r = if (i % 2 == 0) outerR else innerR
                    val px = (cx + r * Math.cos(angle)).toFloat()
                    val py = (cy + r * Math.sin(angle)).toFloat()
                    if (i == 0) path.moveTo(px, py) else path.lineTo(px, py)
                }
                path.close()
                canvas.drawPath(path, paint)
            }
            override fun setAlpha(alpha: Int) { paint.alpha = alpha }
            override fun setColorFilter(colorFilter: ColorFilter?) { paint.colorFilter = colorFilter }
            @Deprecated("Deprecated in Java")
            override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
        }
    }

    private fun createMusicNoteDrawable(color: Int): Drawable {
        val s = dp(22)
        return object : Drawable() {
            private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                this.color = color
                this.style = Paint.Style.FILL
            }
            private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                this.color = color
                this.style = Paint.Style.STROKE
                this.strokeWidth = dp(2).toFloat()
                this.strokeCap = Paint.Cap.ROUND
            }
            override fun getIntrinsicWidth(): Int = s
            override fun getIntrinsicHeight(): Int = s
            override fun draw(canvas: Canvas) {
                val cx = bounds.exactCenterX()
                val cy = bounds.exactCenterY()
                val noteX = cx - dp(2).toFloat()
                val noteY = cy + dp(4).toFloat()
                canvas.drawCircle(noteX, noteY, dp(3).toFloat(), fillPaint)
                canvas.drawLine(
                    noteX + dp(2).toFloat(),
                    noteY,
                    noteX + dp(2).toFloat(),
                    cy - dp(7).toFloat(),
                    strokePaint
                )
                canvas.drawLine(
                    noteX + dp(2).toFloat(),
                    cy - dp(7).toFloat(),
                    cx + dp(6).toFloat(),
                    cy - dp(5).toFloat(),
                    strokePaint
                )
            }
            override fun setAlpha(alpha: Int) {
                fillPaint.alpha = alpha
                strokePaint.alpha = alpha
            }
            override fun setColorFilter(colorFilter: ColorFilter?) {
                fillPaint.colorFilter = colorFilter
                strokePaint.colorFilter = colorFilter
            }
            @Deprecated("Deprecated in Java")
            override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
        }
    }

    // ==================== PICTURE-IN-PICTURE (PRESERVED BACKGROUND INTEGRATION) ====================
    private fun getClampedAspectRatio(): Rational {
        val w = if (videoW > 0) videoW else 16
        val h = if (videoH > 0) videoH else 9
        val ratio = w.toDouble() / h.toDouble()
        return when {
            ratio < 0.41841 -> Rational(100, 239)
            ratio > 2.39000 -> Rational(239, 100)
            else -> Rational(w, h)
        }
    }

    private fun buildPipParams(): PictureInPictureParams? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return null
        val isPlaying = try { playerReady && videoView.isPlaying } catch (_: Throwable) { false }
        val iconRes = if (isPlaying) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play
        val title = if (isPlaying) "Pause" else "Play"
        val icon = Icon.createWithResource(this, iconRes)
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val intent = Intent(ACTION_PIP_PLAY_PAUSE).setPackage(packageName)
        val pi = PendingIntent.getBroadcast(this, PIP_CONTROL_REQUEST_CODE, intent, flags)
        val action = RemoteAction(icon, title, title, pi)

        return PictureInPictureParams.Builder()
            .setAspectRatio(getClampedAspectRatio())
            .setActions(listOf(action))
            .build()
    }

    private fun updatePipActions() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && isInPictureInPictureMode) {
            buildPipParams()?.let { params ->
                try { setPictureInPictureParams(params) } catch (_: Throwable) {}
            }
        }
    }

    private fun enterPipModeIfAllowed() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                val params = buildPipParams()
                if (params != null) {
                    enterPictureInPictureMode(params)
                } else {
                    enterPictureInPictureMode()
                }
            } catch (_: Throwable) {}
        }
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (autoPipEnabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val isPlaying = try { playerReady && videoView.isPlaying } catch (_: Throwable) { false }
            if (isPlaying && !isInPictureInPictureMode) {
                enterPipModeIfAllowed()
            }
        }
    }

    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        if (isInPictureInPictureMode) {
            hudOverlay.visibility = View.GONE
            FloatingBubbleService.setOmniDropForeground(false)
        } else {
            showControls()
            FloatingBubbleService.setOmniDropForeground(true)
        }
    }

    // ==================== AUDIO EXTRACTION MODAL ====================
    private var audioExtractDialogOverlay: FrameLayout? = null

    private fun triggerAudioExtraction() {
        val currentItem = playlist.getOrNull(currentIndex) ?: return
        val videoUriStr = currentItem.uri
        if (videoUriStr.isBlank()) return
        val srcUri = Uri.parse(videoUriStr)

        try {
            if (playerReady && videoView.isPlaying) {
                videoView.pause()
                updatePlayPauseIcon(isPlaying = false)
            }
        } catch (_: Throwable) {}

        audioExtractDialogOverlay?.let { try { rootContainer.removeView(it) } catch (_: Throwable) {} }

        val overlay = FrameLayout(this).apply {
            this.setBackgroundColor(Color.parseColor("#CC000000"))
            this.isClickable = true
            this.isFocusable = true
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }
        audioExtractDialogOverlay = overlay

        val card = LinearLayout(this).apply {
            this.orientation = LinearLayout.VERTICAL
            this.setPadding(dp(20), dp(18), dp(20), dp(18))
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = dp(16).toFloat()
                this.setColor(Color.parseColor("#161616"))
            }
            this.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.gravity = Gravity.CENTER
                this.leftMargin = dp(24)
                this.rightMargin = dp(24)
            }
        }

        val titleTv = TextView(this).apply {
            this.text = "Extract audio"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        }
        card.addView(titleTv)

        val subTitleTv = TextView(this).apply {
            this.text = currentItem.title
            this.setTextColor(Color.parseColor("#9CA3AF"))
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            this.typeface = Typeface.SANS_SERIF
            this.setSingleLine(true)
            this.ellipsize = TextUtils.TruncateAt.END
            this.layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.topMargin = dp(4)
                this.bottomMargin = dp(16)
            }
        }
        card.addView(subTitleTv)

        val progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            this.isIndeterminate = false
            this.max = 100
            this.progress = 0
            this.progressTintList = ColorStateList.valueOf(Color.parseColor(ACCENT_HEX))
            this.progressBackgroundTintList = ColorStateList.valueOf(Color.parseColor("#33FFFFFF"))
            this.layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(6)
            ).apply {
                this.bottomMargin = dp(10)
            }
        }
        card.addView(progressBar)

        val statusTv = TextView(this).apply {
            this.text = "Extracting audio track (0%)..."
            this.setTextColor(Color.parseColor("#D1D5DB"))
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            this.typeface = Typeface.SANS_SERIF
        }
        card.addView(statusTv)

        val buttonRow = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.END
            this.layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.topMargin = dp(16)
            }
            this.visibility = View.GONE
        }

        val openBtn = TextView(this).apply {
            this.text = "Open"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            this.setPadding(dp(16), dp(8), dp(16), dp(8))
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = dp(12).toFloat()
                this.setColor(Color.parseColor(ACCENT_HEX))
            }
            this.layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.rightMargin = dp(8)
            }
        }

        val shareBtn = TextView(this).apply {
            this.text = "Share"
            this.setTextColor(Color.WHITE)
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            this.setPadding(dp(16), dp(8), dp(16), dp(8))
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = dp(12).toFloat()
                this.setColor(Color.parseColor("#2A2A2A"))
            }
            this.layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                this.rightMargin = dp(8)
            }
        }

        val closeBtn = TextView(this).apply {
            this.text = "Close"
            this.setTextColor(Color.parseColor("#9CA3AF"))
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            this.setPadding(dp(14), dp(8), dp(14), dp(8))
            this.setOnClickListener {
                try { rootContainer.removeView(overlay) } catch (_: Throwable) {}
                audioExtractDialogOverlay = null
            }
        }

        buttonRow.addView(closeBtn)
        buttonRow.addView(shareBtn)
        buttonRow.addView(openBtn)
        card.addView(buttonRow)
        overlay.addView(card)
        rootContainer.addView(overlay)

        VideoDownloaderPlugin.extractAudioDirect(
            this,
            srcUri,
            currentItem.title,
            onProgress = { pct ->
                mainHandler.post {
                    progressBar.progress = pct
                    statusTv.text = "Extracting audio track ($pct%)..."
                }
            },
            onSuccess = { outUri, fileName ->
                mainHandler.post {
                    progressBar.progress = 100
                    statusTv.text = "Saved to Music/OmniDrop ($fileName)"
                    statusTv.setTextColor(Color.parseColor("#34D399"))
                    buttonRow.visibility = View.VISIBLE
                    openBtn.setOnClickListener {
                        try {
                            val intent = Intent(Intent.ACTION_VIEW).apply {
                                setDataAndType(outUri, "audio/*")
                                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                            }
                            startActivity(intent)
                        } catch (_: Exception) {
                            showToastBanner("No audio player found")
                        }
                    }
                    shareBtn.setOnClickListener {
                        try {
                            val intent = Intent(Intent.ACTION_SEND).apply {
                                type = "audio/*"
                                putExtra(Intent.EXTRA_STREAM, outUri)
                                putExtra(Intent.EXTRA_SUBJECT, fileName)
                                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                            }
                            startActivity(Intent.createChooser(intent, "Share Audio"))
                        } catch (_: Exception) {}
                    }
                }
            },
            onError = { errMsg ->
                mainHandler.post {
                    statusTv.text = "Could not extract audio: $errMsg"
                    statusTv.setTextColor(Color.parseColor("#F87171"))
                    buttonRow.visibility = View.VISIBLE
                    openBtn.visibility = View.GONE
                    shareBtn.visibility = View.GONE
                    closeBtn.text = "Dismiss"
                }
            }
        )
    }

    override fun onPause() {
        super.onPause()
        val inPip = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) isInPictureInPictureMode else false
        if (!inPip) {
            FloatingBubbleService.setOmniDropForeground(false)
            saveCurrentPlaybackPosition()
            val isPlaying = try { playerReady && videoView.isPlaying } catch (_: Throwable) { false }
            if (isPlaying) {
                try { videoView.pause() } catch (_: Throwable) {}
                updatePlayPauseIcon(isPlaying = false)
            }
        } else {
            FloatingBubbleService.setOmniDropForeground(false)
        }
        mainHandler.removeCallbacks(updateProgressRunnable)
        mainHandler.removeCallbacks(hideControlsRunnable)
        mainHandler.removeCallbacks(hideToastBannerRunnable)
    }

    override fun onStop() {
        super.onStop()
        val inPip = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) isInPictureInPictureMode else false
        if (!inPip) {
            FloatingBubbleService.setOmniDropForeground(false)
        }
    }

    override fun onResume() {
        super.onResume()
        loadNativeSettings()
        applyWindowFlagsFromSettings()
        val inPip = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) isInPictureInPictureMode else false
        if (!inPip) {
            FloatingBubbleService.setOmniDropForeground(true)
            hideSystemUI()
            if (isControlsVisible) {
                scheduleControlsAutoHide()
            }
            if (playerReady && try { videoView.isPlaying } catch (_: Throwable) { false }) {
                mainHandler.removeCallbacks(updateProgressRunnable)
                mainHandler.post(updateProgressRunnable)
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putInt("saved_index", currentIndex)
        outState.putString("saved_repeat", currentRepeatMode)
    }

    override fun onDestroy() {
        super.onDestroy()
        playerReady = false
        videoW = 0
        videoH = 0
        if (isPipReceiverRegistered) {
            try { unregisterReceiver(pipActionReceiver) } catch (_: Throwable) {}
            isPipReceiverRegistered = false
        }
        audioExtractDialogOverlay?.let { try { rootContainer.removeView(it) } catch (_: Throwable) {} }
        FloatingBubbleService.setOmniDropForeground(false)
        saveCurrentPlaybackPosition()
        mainHandler.removeCallbacksAndMessages(null)
        try { videoView.stopPlayback() } catch (_: Throwable) {}
    }
}
