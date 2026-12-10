package com.omnidrop.app.plugin

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.SharedPreferences
import android.content.pm.ServiceInfo
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.TrafficStats
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.provider.MediaStore
import android.provider.Settings
import android.text.Editable
import android.text.TextUtils
import android.text.TextWatcher
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import android.view.animation.LinearInterpolator
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.text.SimpleDateFormat
import java.util.ArrayDeque
import java.util.Date
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.zip.ZipInputStream
import org.json.JSONArray
import org.json.JSONObject

class FloatingBubbleService : Service() {

    companion object {
        private const val TAG = "OmniDropFloatingSvc"
        private const val SERVICE_NOTIFICATION_ID = 1001
        @Volatile var instance: FloatingBubbleService? = null
        const val CHANNEL_ID = "omnidrop_edge_service_channel"
        private const val PREFS_NAME = "omnidrop_native_prefs"
        private const val PREF_TAB_IS_LEFT = "tab_is_left"
        private const val PREF_TAB_Y = "tab_y_pos"
        private const val PREF_AUTO_DOWNLOAD = "auto_download"
        private const val PREF_BACKEND_URL = "backend_url"
        private const val PREF_API_KEY = "api_key"
        private const val PREF_BACKUP_URL = "backup_backend_url"
        private const val PREF_BACKUP_API_KEY = "backup_api_key"
        private const val PREF_AUTO_SWITCH_BACKUP = "auto_switch_backup"
        private const val PREF_KEEP_BACKUP_AWAKE = "keep_backup_awake"
        private const val PREF_DEFAULT_QUALITY = "default_quality"
        private const val PREF_FLOATING_AUTO_CLEAR = "floating_auto_clear"
        private const val PREF_FLOATING_VIBRATE = "floating_vibrate"
        private const val PREF_FLOATING_HIDE_INSIDE_APP = "floating_hide_inside_app"
        private const val PREF_FLOATING_SIDE = "floating_side"
        private const val PREF_FLOATING_SIZE = "floating_size"
        private const val PREF_FLOATING_OPACITY = "floating_opacity"
        private const val PREF_AUTO_CHECK_UPDATES = "auto_check_updates"
        private const val PREF_SKIPPED_UPDATE_VERSION = "skipped_update_version"
        private const val PREF_LAST_NOTIFIED_UPDATE_VERSION = "last_notified_update_version"
        private const val GITHUB_REPO = "fatormajohn999-gif/J-TEC-downloader-"
        const val UPDATE_CHANNEL_ID = "omnidrop_update_channel"
        const val NOTIFICATION_ID_UPDATE = 1002
        const val PREF_HISTORY_KEY = "native_download_history"

        const val PREF_LAST_FLOATING_ERROR = "last_floating_service_error"
        const val PREF_LAST_FLOATING_ERROR_AT = "last_floating_service_error_at"

        const val PREF_KEEP_ALIVE_LAST_TIME = "keep_alive_last_time"
        const val PREF_KEEP_ALIVE_LAST_MS = "keep_alive_last_ms"
        const val PREF_KEEP_ALIVE_LAST_STATUS = "keep_alive_last_status"
        const val PREF_KEEP_ALIVE_NEXT_TIME = "keep_alive_next_time"
        const val PREF_KEEP_ALIVE_PINGS_TODAY = "keep_alive_pings_today"
        const val PREF_KEEP_ALIVE_LAST_DATE = "keep_alive_last_date"
        const val PREF_KEEP_ALIVE_ACTIVE_MINUTES_MONTH = "keep_alive_active_minutes_month"
        const val PREF_KEEP_ALIVE_ACTIVE_MONTH_KEY = "keep_alive_active_month_key"
        const val PREF_PANEL_COMPACT = "floating_panel_compact"
        const val KEEP_ALIVE_INTERVAL_MS = 10 * 60 * 1000L // 10 minutes
        const val KEEP_ALIVE_FRESH_WINDOW_MS = 12 * 60 * 1000L // 12 minutes

        const val ACTION_NOTIF_CANCEL = "com.omnidrop.app.action.NOTIF_CANCEL"
        const val ACTION_NOTIF_DELETE = "com.omnidrop.app.action.NOTIF_DELETE"
        const val ACTION_NOTIF_RETRY = "com.omnidrop.app.action.NOTIF_RETRY"
        const val EXTRA_DOWNLOAD_URL = "extra_download_url"
        const val EXTRA_NOTIF_ID = "extra_notif_id"
        const val EXTRA_URI_LIST = "extra_uri_list"
        const val EXTRA_QUALITY = "extra_quality"
        const val EXTRA_TITLE = "extra_title"
        const val EXTRA_STARTED_AS_FOREGROUND = "extra_started_as_foreground"

        @Volatile var isOmniDropInForeground: Boolean = false
        @Volatile private var forceShowUntil: Long = 0L
        private val syncLock = Any()

        data class SyncResult(
            val started: Boolean,
            val running: Boolean,
            val needsOverlayPermission: Boolean = false,
            val startNotAllowed: Boolean = false,
            val errorMessage: String? = null
        )

        fun hasOverlayPermission(context: Context): Boolean {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Settings.canDrawOverlays(context)
            } else {
                true
            }
        }

        fun isHealthyRunning(): Boolean {
            val inst = instance ?: return false
            return !inst.isServiceDestroyed && inst.isTabEnabled && inst.isForegroundPromoted
        }

        fun isForegroundServiceStartNotAllowed(t: Throwable): Boolean {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val clsName = t.javaClass.name
                if (clsName == "android.app.ForegroundServiceStartNotAllowedException") {
                    return true
                }
            }
            return t.cause?.let { isForegroundServiceStartNotAllowed(it) } ?: false
        }

        fun sanitizeDiagnosticText(raw: String?): String {
            if (raw.isNullOrBlank()) return ""
            return raw
                .replace(Regex("https?://[^\\s]+"), "[redacted-url]")
                .replace(Regex("(?i)(x-api-key|authorization|bearer|token|cookie)\\s*[:=]\\s*[^\\s,;]+"), "$1=[redacted]")
                .trim()
                .take(400)
        }

        fun formatThrowableDiagnostic(stage: String, t: Throwable): String {
            val excName = t.javaClass.simpleName.ifBlank { t.javaClass.name }
            val safeMsg = sanitizeDiagnosticText(t.message)
            return if (safeMsg.isNotBlank()) {
                "[$stage] $excName: $safeMsg (SDK ${Build.VERSION.SDK_INT})"
            } else {
                "[$stage] $excName (SDK ${Build.VERSION.SDK_INT})"
            }
        }

        fun buildUserFriendlyStartupError(t: Throwable, isNotAllowed: Boolean): String {
            val excName = t.javaClass.simpleName.ifBlank { t.javaClass.name }
            val safeMsg = sanitizeDiagnosticText(t.message)
            return when {
                isNotAllowed ->
                    "Android blocked starting the floating bar foreground service from the background ($excName). Please open OmniDrop and toggle Floating Tab on."
                t is SecurityException ->
                    "Permission error starting floating bar service ($excName${if (safeMsg.isNotBlank()) ": $safeMsg" else ""})."
                t.javaClass.name == "android.app.MissingForegroundServiceTypeException" ||
                    t.javaClass.name == "android.app.InvalidForegroundServiceTypeException" ->
                    "Foreground service type error ($excName${if (safeMsg.isNotBlank()) ": $safeMsg" else ""})."
                t is WindowManager.BadTokenException ->
                    "Could not attach floating overlay window (Display over other apps permission required)."
                else ->
                    "Failed to start floating bar service ($excName${if (safeMsg.isNotBlank()) ": $safeMsg" else ""})."
            }
        }

        fun recordStartupDiagnostic(
            context: Context,
            stage: String,
            message: String,
            throwable: Throwable? = null
        ) {
            val safeSummary = sanitizeDiagnosticText(message).ifBlank { "[$stage] Unknown startup error" }
            try {
                val p = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                p.edit().apply {
                    this.putString(PREF_LAST_FLOATING_ERROR, safeSummary)
                    this.putLong(PREF_LAST_FLOATING_ERROR_AT, System.currentTimeMillis())
                    this.apply()
                }
            } catch (prefErr: Throwable) {
                Log.w(TAG, "Failed to persist startup diagnostic pref: ${prefErr.javaClass.simpleName}")
            }

            try {
                val crashFile = File(context.filesDir, "last_crash.txt")
                val stamp = SimpleDateFormat("yyyy-MM-dd HH:mm:ss z", Locale.US).format(Date())
                val stackSnippet = if (throwable != null) {
                    val sw = java.io.StringWriter()
                    throwable.printStackTrace(java.io.PrintWriter(sw))
                    sanitizeDiagnosticText(sw.toString().lineSequence().take(18).joinToString("\n"))
                } else {
                    ""
                }
                val entry = buildString {
                    append("[$stamp] FloatingBubbleService startup failure ($stage)\n")
                    append("SDK: ").append(Build.VERSION.SDK_INT).append(" (").append(Build.VERSION.RELEASE ?: "?").append(")\n")
                    append(safeSummary).append("\n")
                    if (stackSnippet.isNotBlank()) {
                        append(stackSnippet).append("\n")
                    }
                    append("\n")
                }
                val existing = if (crashFile.exists()) {
                    try { crashFile.readText(Charsets.UTF_8) } catch (_: Throwable) { "" }
                } else {
                    ""
                }
                val combined = (entry + existing).take(12_000)
                crashFile.writeText(combined, Charsets.UTF_8)
            } catch (fileErr: Throwable) {
                Log.w(TAG, "Failed to write last_crash.txt startup diagnostic: ${fileErr.javaClass.simpleName}")
            }
        }

        fun clearStartupDiagnostic(context: Context) {
            try {
                val p = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                if (!p.getString(PREF_LAST_FLOATING_ERROR, "").isNullOrEmpty()) {
                    p.edit().apply {
                        this.remove(PREF_LAST_FLOATING_ERROR)
                        this.remove(PREF_LAST_FLOATING_ERROR_AT)
                        this.apply()
                    }
                }
            } catch (_: Throwable) {}
        }

        fun syncService(context: Context): SyncResult = synchronized(syncLock) {
            val appCtx = context.applicationContext ?: context
            val p = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val shouldRun = p.getBoolean("floating_bubble_enabled", false)

            val inst = instance
            val result: SyncResult = if (shouldRun) {
                if (!hasOverlayPermission(appCtx)) {
                    val msg = "Overlay permission (Display over other apps) is required before starting the Floating Edge Tab."
                    Log.w(TAG, "syncService aborted: $msg")
                    recordStartupDiagnostic(appCtx, "overlay_permission", msg, null)
                    SyncResult(
                        started = false,
                        running = false,
                        needsOverlayPermission = true,
                        errorMessage = msg
                    )
                } else {
                    ensureNotificationChannel(appCtx)
                    if (inst != null && !inst.isServiceDestroyed && inst.isForegroundPromoted) {
                        inst.syncViews()
                        SyncResult(started = true, running = true)
                    } else {
                        val intent = Intent(appCtx, FloatingBubbleService::class.java).apply {
                            this.putExtra(EXTRA_STARTED_AS_FOREGROUND, true)
                        }
                        try {
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                                appCtx.startForegroundService(intent)
                            } else {
                                appCtx.startService(intent)
                            }
                            SyncResult(started = true, running = true)
                        } catch (t: Throwable) {
                            val isNotAllowed = isForegroundServiceStartNotAllowed(t)
                            val detail = formatThrowableDiagnostic("syncService.startForegroundService", t)
                            Log.e(TAG, detail, t)
                            recordStartupDiagnostic(
                                context = appCtx,
                                stage = if (isNotAllowed) "fgs_start_not_allowed" else "start_service_failed",
                                message = detail,
                                throwable = t
                            )
                            SyncResult(
                                started = false,
                                running = false,
                                startNotAllowed = isNotAllowed,
                                errorMessage = buildUserFriendlyStartupError(t, isNotAllowed)
                            )
                        }
                    }
                }
            } else {
                if (inst != null && !inst.isServiceDestroyed) {
                    try {
                        val intent = Intent(appCtx, FloatingBubbleService::class.java)
                        appCtx.stopService(intent)
                    } catch (t: Throwable) {
                        Log.w(TAG, "syncService stopService warning: ${t.javaClass.simpleName}: ${t.message}")
                    }
                }
                SyncResult(started = false, running = false)
            }

            QuickTileService.updateTile(appCtx)
            result
        }

        fun setOmniDropForeground(inForeground: Boolean) {
            isOmniDropInForeground = inForeground
            instance?.onAppForegroundChanged(inForeground)
        }

        fun ensureNotificationChannel(context: Context) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val channel = NotificationChannel(
                    CHANNEL_ID,
                    "OmniDrop Edge Tab Service",
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    this.description = "Keeps the OmniDrop hardware edge download tool active"
                    this.setShowBadge(false)
                }
                val updateChannel = NotificationChannel(
                    UPDATE_CHANNEL_ID,
                    "OmniDrop Updates",
                    NotificationManager.IMPORTANCE_DEFAULT
                ).apply {
                    this.description = "Notifications for new OmniDrop app and firmware updates"
                }
                val manager = context.getSystemService(NotificationManager::class.java)
                manager?.createNotificationChannel(channel)
                manager?.createNotificationChannel(updateChannel)
            }
        }

        fun testTabNow(durationMs: Long = 5000L) {
            forceShowUntil = System.currentTimeMillis() + durationMs
            instance?.let { s ->
                s.mainHandler.post {
                    s.updateForegroundVisibility()
                    s.resetIdleFade()
                }
                s.mainHandler.postDelayed({
                    s.updateForegroundVisibility()
                }, durationMs + 100L)
            }
        }

        val SUPPORTED_DOMAINS = arrayOf(
            "tiktok.com",
            "vt.tiktok.com",
            "youtube.com",
            "youtu.be",
            "instagram.com",
            "facebook.com",
            "fb.watch"
        )

        fun extractSupportedUrl(text: String?): String? {
            if (text.isNullOrBlank()) return null
            val regex = "(https?://[^\\s]+)".toRegex()
            val match = regex.find(text) ?: return null
            val raw = match.value.trim()
            try {
                val host = Uri.parse(raw).host?.lowercase() ?: return null
                val isSupported = SUPPORTED_DOMAINS.any { d -> host == d || host.endsWith(".$d") }
                return if (isSupported) VideoDownloaderPlugin.normalizeUrl(raw) else null
            } catch (e: Exception) {
                return null
            }
        }
    }

    private var windowManager: WindowManager? = null
    private var prefs: SharedPreferences? = null

    // Edge Tab Views
    private var tabRootView: FrameLayout? = null
    private var tabInnerFrame: EdgeLatchTabView? = null
    private var tabLayoutParams: WindowManager.LayoutParams? = null

    // Panel Views
    private var panelRootOverlay: FrameLayout? = null
    private var panelMachineCard: MachineCardView? = null
    private var compactToggleBtn: TextView? = null
    private var collapsibleBodyContainer: LinearLayout? = null

    // Server Core Views
    private var serverReactorView: ServerReactorView? = null
    private var activeServerLedDot: View? = null
    private var activeServerStatusText: TextView? = null
    private var keepAliveLedDot: View? = null
    private var keepAliveStateLabel: TextView? = null
    private var keepAliveLastPingLine: TextView? = null
    private var keepAliveNextPingLine: TextView? = null
    private var keepAliveAwakeForLine: TextView? = null
    private var wakeNowBtn: TextView? = null

    // Clipboard Hint Chip & Input
    private var clipboardHintChip: TextView? = null
    private var clipboardDetectedUrl: String? = null
    private var linkEditText: EditText? = null
    private var smartKeyBtn: TextView? = null
    private var retryBtn: View? = null
    private var manualDownloadBtn: View? = null
    private var progressContainer: LinearLayout? = null
    private var progressStatusText: TextView? = null
    private var progressSpeedText: TextView? = null
    private var segmentedProgressBar: SegmentedProgressBar? = null
    private var finishedActionsLayout: LinearLayout? = null

    // Telemetry, Speed Arc Gauge, Graph & Today Stats
    private var speedArcGaugeView: SpeedArcGaugeView? = null
    private var serverLedDot: View? = null
    private var serverStatusText: TextView? = null
    private var netLedDot: View? = null
    private var netStatusText: TextView? = null
    private var trafficDnText: TextView? = null
    private var trafficUpText: TextView? = null
    private var queueStatusText: TextView? = null
    private var pingGraphView: PingGraphView? = null
    private var todayStatsText: TextView? = null
    private var autoDownloadSwitchTrack: FrameLayout? = null
    private var autoDownloadToggleLed: View? = null
    private var autoDownloadToggleText: TextView? = null

    // State
    private var isLeftEdge: Boolean = true
    private var tabYPosition: Int = 300
    private var isPanelOpen: Boolean = false
    private var isCompactMode: Boolean = false
    private var isDownloading: Boolean = false
    private var autoDownloadEnabled: Boolean = true
    private var autoClearEnabled: Boolean = true
    private var vibrateEnabled: Boolean = true
    private var hideInsideAppEnabled: Boolean = true
    private var backendUrl: String = ""
    private var apiKey: String = ""
    private var backupBackendUrl: String = ""
    private var backupApiKey: String = ""
    private var autoSwitchToBackup: Boolean = true
    private var keepBackupAwake: Boolean = false
    private var defaultQuality: String = "best"
    private var floatingSize: String = "medium"
    private var floatingOpacityPercent: Int = 45
    private var lastFinishedFileUri: String? = null
    private var lastFailedUrl: String? = null
    @Volatile private var currentDownloadSpeedMb: Double = 0.0

    // Active Download Tracking for Cancellation
    @Volatile private var isDownloadCancelled: Boolean = false
    private var activeDownloadConnection: HttpURLConnection? = null
    private var activeDownloadOutputStream: OutputStream? = null
    private var activeTargetUri: Uri? = null
    @Volatile private var activeTargetPartFile: File? = null
    private var activeNormalizedUrl: String? = null
    @Volatile private var isWaitingForBytes: Boolean = false
    @Volatile private var downloadWaitStartedAt: Long = 0L
    @Volatile private var wakeRetryStatusText: String? = null

    // Download Queue
    private val downloadQueue = ArrayDeque<String>()

    // Typing timestamp and Auto-Clear Runnable
    private var lastTypingTimestamp: Long = 0L
    private var autoClearRunnable: Runnable? = null

    // Idle Fade Runnable (5 seconds without interaction)
    private val idleFadeRunnable = Runnable {
        if (!isDownloading && !isPanelOpen) {
            val targetAlpha = (floatingOpacityPercent.coerceIn(15, 100) / 100f)
            tabRootView?.animate()?.alpha(targetAlpha)?.setDuration(400L)?.start()
        }
    }

    // Dual Ping Readings
    private var serverPingMs: Int = -1
    private var serverState: String = "OFF" // "ONLINE", "SLEEP", "WAKING", "OFF"
    private var netPingMs: Int = -1
    private var isScreenOn: Boolean = true

    // Traffic Rates
    private var lastRxBytes: Long = 0
    private var lastTxBytes: Long = 0
    private var lastTrafficSampleTime: Long = 0

    // Deduplication
    private val recentDownloads = ConcurrentHashMap<String, Long>()

    // Auto-check updates state
    private var autoCheckUpdatesEnabled: Boolean = true
    @Volatile private var isTabEnabled: Boolean = false
    @Volatile private var isForegroundPromoted: Boolean = false
    @Volatile private var hasScreenReceiverRegistered: Boolean = false
    @Volatile private var isTabViewAttached: Boolean = false
    @Volatile private var isPanelOverlayAttached: Boolean = false
    private val activeNotifActionsCount = java.util.concurrent.atomic.AtomicInteger(0)
    @Volatile private var activeDownloadNotifId: Int = -1
    @Volatile private var activeDownloadControl: VideoDownloaderPlugin.Companion.ActiveDownloadControl? = null

    // Keep-Alive State (automatic 10-minute Render keep-alive tied strictly to floating tab)
    @Volatile private var isServiceDestroyed: Boolean = false
    @Volatile private var isKeepAlivePinging: Boolean = false
    @Volatile private var keepAlivePingStartedAt: Long = 0L
    @Volatile private var keepAliveSessionFirstAwakeTime: Long = 0L
    @Volatile private var keepAliveLastPingTime: Long = 0L
    @Volatile private var keepAliveLastPingMs: Int = -1
    @Volatile private var keepAliveLastStatus: String = "IDLE" // IDLE, WAKING, OK, SLEEP, OFFLINE
    @Volatile private var keepAliveNextPingTime: Long = 0L
    @Volatile private var keepAlivePingsToday: Int = 0
    @Volatile private var keepAliveLastDateStr: String = ""
    @Volatile private var keepAliveLastActiveBucketTime: Long = 0L

    private var keepAliveThread: HandlerThread? = null
    private var keepAliveHandler: Handler? = null

    private val keepAliveRunnable = Runnable {
        performKeepAlivePing(isManualWake = false)
    }

    // Threading
    private val mainHandler = Handler(Looper.getMainLooper())
    private val backgroundExecutor = Executors.newFixedThreadPool(3)

    private val downloadWaitTimerRunnable = object : Runnable {
        override fun run() {
            if (!isDownloading || !isWaitingForBytes || isDownloadCancelled || isServiceDestroyed) return
            val elapsedSec = ((System.currentTimeMillis() - downloadWaitStartedAt) / 1000L).coerceAtLeast(1L)
            val override = wakeRetryStatusText
            progressStatusText?.text = if (override != null) override else "Connecting... ${elapsedSec}s"
            mainHandler.postDelayed(this, 1000L)
        }
    }

    // Periodic Update Check Runnable (5s after start, then every 4 hours)
    private val updateCheckRunnable = object : Runnable {
        override fun run() {
            if (autoCheckUpdatesEnabled) {
                checkAppUpdatesInBackground()
            }
            mainHandler.postDelayed(this, 4 * 3600 * 1000L)
        }
    }

    // Periodic NET-Ping Runnable (every 5 seconds while screen is on & panel is open, does NOT hit Render)
    private val dualPingRunnable = object : Runnable {
        override fun run() {
            if (isScreenOn && isPanelOpen) {
                measureNetPing()
            }
            mainHandler.postDelayed(this, 5000L)
        }
    }

    // Traffic & Keep-Alive 1s Live Ticker Runnable (while panel is open)
    private val trafficRunnable = object : Runnable {
        override fun run() {
            if (isScreenOn && isPanelOpen) {
                sampleTrafficStats()
                updateKeepAliveUI()
            }
            if (isPanelOpen) {
                mainHandler.postDelayed(this, 1000L)
            }
        }
    }

    // Screen Receiver
    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val act = intent?.action
            if (Intent.ACTION_SCREEN_OFF == act) {
                isScreenOn = false
            } else if (Intent.ACTION_SCREEN_ON == act) {
                isScreenOn = true
                resetIdleFade()
                if (isPanelOpen) {
                    measureNetPing()
                }
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun promoteToForeground(stage: String): Boolean {
        ensureNotificationChannel(this)
        return try {
            val notification = buildServiceNotification()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                    SERVICE_NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                )
            } else {
                startForeground(SERVICE_NOTIFICATION_ID, notification)
            }
            isForegroundPromoted = true
            true
        } catch (t: Throwable) {
            isForegroundPromoted = false
            val detail = formatThrowableDiagnostic(stage, t)
            Log.e(TAG, detail, t)
            recordStartupDiagnostic(this, stage, detail, t)
            false
        }
    }

    private fun stopForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
        } catch (t: Throwable) {
            Log.w(TAG, "stopForeground warning: ${t.javaClass.simpleName}: ${t.message}")
        } finally {
            isForegroundPromoted = false
        }
    }

    override fun onCreate() {
        super.onCreate()
        instance = this
        isServiceDestroyed = false
        isForegroundPromoted = false
        hasScreenReceiverRegistered = false
        isOmniDropInForeground = false
        windowManager = getSystemService(Context.WINDOW_SERVICE) as? WindowManager
        prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

        loadSavedSettings()
        ensureNotificationChannel(this)
        NotificationHelper.ensureChannels(this)

        try {
            val filter = IntentFilter().apply {
                this.addAction(Intent.ACTION_SCREEN_ON)
                this.addAction(Intent.ACTION_SCREEN_OFF)
            }
            ContextCompat.registerReceiver(
                this,
                screenReceiver,
                filter,
                ContextCompat.RECEIVER_NOT_EXPORTED
            )
            hasScreenReceiverRegistered = true
        } catch (t: Throwable) {
            hasScreenReceiverRegistered = false
            val detail = formatThrowableDiagnostic("onCreate.registerReceiver", t)
            Log.e(TAG, detail, t)
            recordStartupDiagnostic(this, "onCreate.registerReceiver", detail, t)
        }

        if (isTabEnabled && hasOverlayPermission(this)) {
            QuickTileService.updateTile(this)
            val promoted = promoteToForeground("onCreate.startForeground")
            if (promoted) {
                initEdgeTab()
                initPanelOverlay()
                resetIdleFade()
                startTabRuntimeLoops()
                if (isTabViewAttached) {
                    clearStartupDiagnostic(this)
                }
            }
        } else if (isTabEnabled && !hasOverlayPermission(this)) {
            val msg = "Overlay permission missing during FloatingBubbleService.onCreate"
            Log.w(TAG, msg)
            recordStartupDiagnostic(this, "onCreate.overlay_permission", msg, null)
        }
    }

    private fun startTabRuntimeLoops() {
        if (isServiceDestroyed) return
        if (keepAliveThread == null) {
            val ht = HandlerThread("OmniDropKeepAlive").apply {
                this.start()
            }
            keepAliveThread = ht
            keepAliveHandler = Handler(ht.looper)
        }
        mainHandler.removeCallbacks(dualPingRunnable)
        mainHandler.post(dualPingRunnable)
        mainHandler.removeCallbacks(updateCheckRunnable)
        mainHandler.postDelayed(updateCheckRunnable, 5000L)
        keepAliveHandler?.removeCallbacks(keepAliveRunnable)
        keepAliveHandler?.post(keepAliveRunnable)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val startedAsForeground = intent?.getBooleanExtra(EXTRA_STARTED_AS_FOREGROUND, false) == true
        val action = intent?.action
        if (action == ACTION_NOTIF_CANCEL || action == ACTION_NOTIF_DELETE || action == ACTION_NOTIF_RETRY) {
            if (startedAsForeground && !isForegroundPromoted) {
                promoteToForeground("onStartCommand.notifAction")
            }
            handleNotificationAction(intent, startId)
            return START_NOT_STICKY
        }

        val tabOn = prefs?.getBoolean("floating_bubble_enabled", false) ?: isTabEnabled
        isTabEnabled = tabOn
        if (!isTabEnabled) {
            if (startedAsForeground && !isForegroundPromoted) {
                promoteToForeground("onStartCommand.transientStop")
            }
            finishTransientStopIfIdle(startId, synchronousIfIdle = true)
            return START_NOT_STICKY
        }

        if (!hasOverlayPermission(this)) {
            val msg = "Display over other apps permission is not granted; cannot show Floating Edge Tab."
            Log.w(TAG, "onStartCommand aborted: $msg")
            recordStartupDiagnostic(this, "onStartCommand.overlay_permission", msg, null)
            prefs?.edit()?.apply {
                this.putBoolean("floating_bubble_enabled", false)
                this.apply()
            }
            isTabEnabled = false
            QuickTileService.updateTile(this)
            if (startedAsForeground && !isForegroundPromoted) {
                promoteToForeground("onStartCommand.missingOverlayStop")
            }
            finishTransientStopIfIdle(startId, synchronousIfIdle = true)
            return START_NOT_STICKY
        }

        val stage = if (intent == null) "onStartCommand.stickyRestart" else "onStartCommand.startForeground"
        val promoted = promoteToForeground(stage)
        if (!promoted) {
            // Do not stay alive without foreground promotion (otherwise Android throws ForegroundServiceDidNotStartInTimeException)
            if (intent == null) {
                Log.w(TAG, "Stopping after failed OS sticky restart foreground promotion.")
            }
            removeTabViews()
            stopForegroundCompat()
            stopSelfResult(startId)
            QuickTileService.updateTile(this)
            return START_NOT_STICKY
        }

        syncViews()
        QuickTileService.updateTile(this)
        return START_STICKY
    }

    private fun finishTransientStopIfIdle(startId: Int, synchronousIfIdle: Boolean = false) {
        val stopBlock = Runnable {
            try {
                val stillTabOff = !(prefs?.getBoolean("floating_bubble_enabled", false) ?: false)
                val overlayMissing = !hasOverlayPermission(this@FloatingBubbleService)
                if ((stillTabOff || overlayMissing) && activeNotifActionsCount.get() <= 0 && !isDownloading) {
                    removeTabViews()
                    stopForegroundCompat()
                    stopSelfResult(startId)
                } else if (!stillTabOff && !overlayMissing && !isServiceDestroyed) {
                    isTabEnabled = true
                    if (!isForegroundPromoted) {
                        promoteToForeground("finishTransientStopIfIdle.reEnabled")
                    }
                    syncViews()
                }
            } catch (t: Throwable) {
                Log.w(TAG, "finishTransientStopIfIdle error: ${t.javaClass.simpleName}: ${t.message}")
            }
        }
        if (synchronousIfIdle && Looper.myLooper() == Looper.getMainLooper()) {
            stopBlock.run()
        } else {
            mainHandler.post(stopBlock)
        }
    }

    private fun handleNotificationAction(intent: Intent, startId: Int) {
        when (intent.action) {
            ACTION_NOTIF_CANCEL -> {
                val targetUrl = intent.getStringExtra(EXTRA_DOWNLOAD_URL)
                val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1)
                if (activeDownloadNotifId > 0 && (notifId == activeDownloadNotifId || (targetUrl != null && VideoDownloaderPlugin.normalizeUrl(targetUrl) == activeNormalizedUrl))) {
                    cancelCurrentDownload()
                }
                VideoDownloaderPlugin.cancelActiveDownload(this, targetUrl, notifId)
                if (!isTabEnabled) {
                    finishTransientStopIfIdle(startId)
                }
            }
            ACTION_NOTIF_DELETE -> {
                val uriList = intent.getStringArrayListExtra(EXTRA_URI_LIST) ?: ArrayList()
                val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1)
                if (notifId > 0) {
                    NotificationHelper.cancelNotification(this, notifId)
                }
                if (uriList.isEmpty()) {
                    if (!isTabEnabled) finishTransientStopIfIdle(startId)
                    return
                }
                activeNotifActionsCount.incrementAndGet()
                backgroundExecutor.execute {
                    try {
                        val deletedList = ArrayList<String>()
                        val deletedPrivateKeys = HashSet<String>()
                        var needsSystemConfirm = false
                        val resolver = contentResolver
                        for (uStr in uriList) {
                            val uri = try { Uri.parse(uStr) } catch (_: Throwable) { null } ?: continue
                            if (uri.scheme == "file") {
                                try {
                                    val privFile = VideoDownloaderPlugin.resolvePrivateVideoFile(this@FloatingBubbleService, uStr)
                                    if (privFile != null && privFile.exists()) {
                                        deletedPrivateKeys.add("${privFile.name}_${privFile.length()}")
                                        if (privFile.delete() || !privFile.exists()) {
                                            deletedList.add(uStr)
                                            VideoDownloaderPlugin.removeMetadataForFile(this@FloatingBubbleService, privFile.name, uStr)
                                            VideoDownloaderPlugin.removeHistoryByUri(this@FloatingBubbleService, uStr)
                                        }
                                    } else {
                                        deletedList.add(uStr)
                                        VideoDownloaderPlugin.removeMetadataForFile(this@FloatingBubbleService, File(uri.path ?: "").name, uStr)
                                        VideoDownloaderPlugin.removeHistoryByUri(this@FloatingBubbleService, uStr)
                                    }
                                } catch (_: Throwable) {}
                                continue
                            }
                            try {
                                val rows = resolver.delete(uri, null, null)
                                if (rows > 0) {
                                    deletedList.add(uStr)
                                    VideoDownloaderPlugin.removeHistoryByUri(this@FloatingBubbleService, uStr)
                                } else {
                                    var stillExists = false
                                    try {
                                        resolver.query(uri, arrayOf(MediaStore.MediaColumns._ID), null, null, null)?.use { c ->
                                            stillExists = c.count > 0
                                        }
                                    } catch (_: Throwable) {}
                                    if (stillExists) {
                                        needsSystemConfirm = true
                                    } else {
                                        deletedList.add(uStr)
                                        VideoDownloaderPlugin.removeHistoryByUri(this@FloatingBubbleService, uStr)
                                    }
                                }
                            } catch (_: SecurityException) {
                                needsSystemConfirm = true
                            } catch (_: Throwable) {}
                        }

                        if (deletedPrivateKeys.isNotEmpty()) {
                            VideoDownloaderPlugin.cleanUpDeletedMediaKeys(this@FloatingBubbleService, deletedPrivateKeys)
                        }

                        if (deletedList.isNotEmpty()) {
                            VideoDownloaderPlugin.cleanUpDeletedMediaUris(this@FloatingBubbleService, deletedList)
                            mainHandler.post {
                                try { VideoDownloaderPlugin.instance?.emitLibraryChanged() } catch (_: Throwable) {}
                                if (isTabEnabled) refreshTodayStatsUI()
                            }
                        }

                        if (needsSystemConfirm) {
                            val mainClass = try { Class.forName("com.omnidrop.app.MainActivity") } catch (_: Throwable) { null }
                            if (mainClass != null) {
                                val openVideos = Intent(this@FloatingBubbleService, mainClass).apply {
                                    this.putExtra("open_tab", "videos")
                                    this.putExtra("notif_message", "Tap Delete in the Videos tab to confirm removing this file on Android.")
                                    this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                                }
                                startActivity(openVideos)
                            }
                        }
                    } catch (_: Throwable) {
                    } finally {
                        activeNotifActionsCount.decrementAndGet()
                        if (!isTabEnabled) {
                            finishTransientStopIfIdle(startId)
                        }
                    }
                }
            }
            ACTION_NOTIF_RETRY -> {
                val url = intent.getStringExtra(EXTRA_DOWNLOAD_URL) ?: ""
                val quality = intent.getStringExtra(EXTRA_QUALITY) ?: defaultQuality
                val title = intent.getStringExtra(EXTRA_TITLE) ?: "Video"
                val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1)
                if (notifId > 0) {
                    NotificationHelper.cancelNotification(this, notifId)
                }
                if (url.isBlank()) {
                    if (!isTabEnabled) finishTransientStopIfIdle(startId)
                    return
                }
                if (isTabEnabled) {
                    mainHandler.post {
                        enqueueOrStartDownload(url, isManual = true, force = true)
                    }
                } else {
                    activeNotifActionsCount.incrementAndGet()
                    VideoDownloaderPlugin.startDetachedRetryDownload(
                        context = applicationContext,
                        rawUrl = url,
                        quality = quality,
                        title = title,
                        onComplete = {
                            activeNotifActionsCount.decrementAndGet()
                            finishTransientStopIfIdle(startId)
                        }
                    )
                }
            }
        }
    }

    private fun loadSavedSettings() {
        prefs?.let { p ->
            isLeftEdge = p.getBoolean(PREF_TAB_IS_LEFT, true)
            tabYPosition = p.getInt(PREF_TAB_Y, 350)
            autoDownloadEnabled = p.getBoolean(PREF_AUTO_DOWNLOAD, true)
            backendUrl = p.getString(PREF_BACKEND_URL, "") ?: ""
            apiKey = p.getString(PREF_API_KEY, "") ?: ""
            backupBackendUrl = p.getString(PREF_BACKUP_URL, "") ?: ""
            backupApiKey = p.getString(PREF_BACKUP_API_KEY, "") ?: ""
            autoSwitchToBackup = p.getBoolean(PREF_AUTO_SWITCH_BACKUP, true)
            keepBackupAwake = p.getBoolean(PREF_KEEP_BACKUP_AWAKE, false)
            defaultQuality = p.getString(PREF_DEFAULT_QUALITY, "best") ?: "best"
            autoClearEnabled = p.getBoolean(PREF_FLOATING_AUTO_CLEAR, true)
            vibrateEnabled = p.getBoolean(PREF_FLOATING_VIBRATE, true)
            hideInsideAppEnabled = p.getBoolean(PREF_FLOATING_HIDE_INSIDE_APP, true)
            autoCheckUpdatesEnabled = p.getBoolean(PREF_AUTO_CHECK_UPDATES, true)
            isCompactMode = p.getBoolean(PREF_PANEL_COMPACT, false)
            floatingSize = p.getString(PREF_FLOATING_SIZE, "medium") ?: "medium"
            floatingOpacityPercent = p.getInt(PREF_FLOATING_OPACITY, 45).coerceIn(15, 100)

            isTabEnabled = p.getBoolean("floating_bubble_enabled", false)

            keepAliveLastPingTime = p.getLong(PREF_KEEP_ALIVE_LAST_TIME, 0L)
            keepAliveLastPingMs = p.getInt(PREF_KEEP_ALIVE_LAST_MS, -1)
            keepAliveLastStatus = p.getString(PREF_KEEP_ALIVE_LAST_STATUS, "IDLE") ?: "IDLE"
            keepAliveNextPingTime = p.getLong(PREF_KEEP_ALIVE_NEXT_TIME, 0L)

            val todayDateStr = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
            val savedDate = p.getString(PREF_KEEP_ALIVE_LAST_DATE, "") ?: ""
            if (savedDate == todayDateStr) {
                keepAliveLastDateStr = savedDate
                keepAlivePingsToday = p.getInt(PREF_KEEP_ALIVE_PINGS_TODAY, 0)
            } else {
                keepAliveLastDateStr = todayDateStr
                keepAlivePingsToday = 0
            }
        }
    }

    fun updateSettings(
        newUrl: String,
        newApiKey: String,
        newQuality: String,
        newAutoDownload: Boolean,
        newAutoClear: Boolean = true,
        newVibrate: Boolean = true,
        newHideInsideApp: Boolean = true,
        newAutoCheckUpdates: Boolean = true,
        newFloatingSide: String? = null,
        newFloatingSize: String? = null,
        newFloatingOpacity: Int? = null,
        newBackupUrl: String? = null,
        newBackupApiKey: String? = null,
        newAutoSwitchToBackup: Boolean? = null,
        newKeepBackupAwake: Boolean? = null
    ) {
        backendUrl = newUrl.trim()
        apiKey = newApiKey.trim()
        if (newBackupUrl != null) {
            backupBackendUrl = newBackupUrl.trim()
        }
        if (newBackupApiKey != null) {
            backupApiKey = newBackupApiKey.trim()
        }
        if (newAutoSwitchToBackup != null) {
            autoSwitchToBackup = newAutoSwitchToBackup
        }
        if (newKeepBackupAwake != null) {
            keepBackupAwake = newKeepBackupAwake
        }
        defaultQuality = newQuality
        autoDownloadEnabled = newAutoDownload
        autoClearEnabled = newAutoClear
        vibrateEnabled = newVibrate
        hideInsideAppEnabled = newHideInsideApp
        autoCheckUpdatesEnabled = newAutoCheckUpdates
        if (!newFloatingSide.isNullOrBlank()) {
            isLeftEdge = newFloatingSide.equals("left", ignoreCase = true)
        }
        if (!newFloatingSize.isNullOrBlank()) {
            floatingSize = newFloatingSize.lowercase()
        }
        if (newFloatingOpacity != null) {
            floatingOpacityPercent = newFloatingOpacity.coerceIn(15, 100)
        }
        prefs?.edit()?.apply {
            this.putString(PREF_BACKEND_URL, backendUrl)
            this.putString(PREF_API_KEY, apiKey)
            this.putString(PREF_BACKUP_URL, backupBackendUrl)
            this.putString(PREF_BACKUP_API_KEY, backupApiKey)
            this.putBoolean(PREF_AUTO_SWITCH_BACKUP, autoSwitchToBackup)
            this.putBoolean(PREF_KEEP_BACKUP_AWAKE, keepBackupAwake)
            this.putString(PREF_DEFAULT_QUALITY, defaultQuality)
            this.putBoolean(PREF_AUTO_DOWNLOAD, autoDownloadEnabled)
            this.putBoolean(PREF_FLOATING_AUTO_CLEAR, autoClearEnabled)
            this.putBoolean(PREF_FLOATING_VIBRATE, vibrateEnabled)
            this.putBoolean(PREF_FLOATING_HIDE_INSIDE_APP, hideInsideAppEnabled)
            this.putBoolean(PREF_AUTO_CHECK_UPDATES, autoCheckUpdatesEnabled)
            this.putBoolean(PREF_TAB_IS_LEFT, isLeftEdge)
            this.putString(PREF_FLOATING_SIDE, if (isLeftEdge) "left" else "right")
            this.putString(PREF_FLOATING_SIZE, floatingSize)
            this.putInt(PREF_FLOATING_OPACITY, floatingOpacityPercent)
            this.apply()
        }
        mainHandler.post {
            updateAutoDownloadUI()
            updateKeepAliveUI()
            applyTabAppearanceLive()
            if (isPanelOpen) {
                measureNetPing()
            }
            updateForegroundVisibility()
            resetIdleFade()
        }
        keepAliveHandler?.let { handler ->
            handler.removeCallbacks(keepAliveRunnable)
            handler.post(keepAliveRunnable)
        }
    }

    private fun computeTabDimensions(sizeName: String): Pair<Int, Int> {
        val density = resources.displayMetrics.density
        return when (sizeName.lowercase()) {
            "small" -> Pair((24 * density).toInt(), (58 * density).toInt())
            "large" -> Pair((36 * density).toInt(), (92 * density).toInt())
            else -> Pair((30 * density).toInt(), (74 * density).toInt())
        }
    }

    private fun applyTabAppearanceLive() {
        val root = tabRootView ?: return
        val lp = tabLayoutParams ?: return
        val (tabWidth, tabHeight) = computeTabDimensions(floatingSize)
        val screenWidth = resources.displayMetrics.widthPixels
        val screenHeight = resources.displayMetrics.heightPixels

        lp.width = tabWidth
        lp.height = tabHeight
        lp.x = if (isLeftEdge) 0 else (screenWidth - tabWidth)
        lp.y = tabYPosition.coerceIn(40, (screenHeight - tabHeight - 80).coerceAtLeast(40))

        tabInnerFrame?.setIsLeft(isLeftEdge)
        try {
            windowManager?.updateViewLayout(root, lp)
            updateGestureExclusion(root)
        } catch (_: Exception) {}
    }

    fun onAppForegroundChanged(inForeground: Boolean) {
        mainHandler.post {
            updateForegroundVisibility()
        }
    }

    fun updateForegroundVisibility() {
        val forceShow = System.currentTimeMillis() < forceShowUntil
        if (hideInsideAppEnabled && isOmniDropInForeground && !forceShow) {
            if (isPanelOpen) {
                closePanel()
            }
            tabRootView?.visibility = View.GONE
        } else {
            tabRootView?.visibility = View.VISIBLE
        }
    }

    fun handleSharedUrl(sharedUrl: String) {
        mainHandler.post {
            resetIdleFade()
            if (!isPanelOpen) {
                openPanel()
            }
            linkEditText?.setText(sharedUrl)
            refreshClipboardHintChip()
            enqueueOrStartDownload(sharedUrl, isManual = false)
        }
    }

    private fun resetIdleFade() {
        mainHandler.removeCallbacks(idleFadeRunnable)
        tabRootView?.animate()?.alpha(1.0f)?.setDuration(150L)?.start()
        if (!isDownloading && !isPanelOpen) {
            mainHandler.postDelayed(idleFadeRunnable, 5000L)
        }
    }

    fun syncViews() {
        val p = prefs ?: getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        isTabEnabled = p.getBoolean("floating_bubble_enabled", false)
        if (isServiceDestroyed) return

        mainHandler.post {
            if (isServiceDestroyed) return@post
            isTabEnabled = p.getBoolean("floating_bubble_enabled", false)
            if (isTabEnabled && hasOverlayPermission(this@FloatingBubbleService)) {
                if (!isTabViewAttached || tabRootView == null) {
                    initEdgeTab()
                    resetIdleFade()
                } else {
                    updateForegroundVisibility()
                }
                if (!isPanelOverlayAttached || panelRootOverlay == null) {
                    initPanelOverlay()
                }
                if (isTabViewAttached) {
                    clearStartupDiagnostic(this@FloatingBubbleService)
                }
                startTabRuntimeLoops()
                updateKeepAliveUI()
            } else {
                if (isTabEnabled && !hasOverlayPermission(this@FloatingBubbleService)) {
                    val msg = "Cannot attach floating bar views without overlay permission."
                    Log.w(TAG, msg)
                    recordStartupDiagnostic(this@FloatingBubbleService, "syncViews.overlay_permission", msg, null)
                }
                removeTabViews()
            }
        }
    }

    private fun removeTabViews() {
        tabRootView?.let { root ->
            if (isTabViewAttached) {
                try {
                    windowManager?.removeViewImmediate(root)
                } catch (_: Throwable) {
                    try { windowManager?.removeView(root) } catch (_: Throwable) {}
                }
            }
        }
        isTabViewAttached = false
        tabRootView = null
        tabInnerFrame = null
        tabLayoutParams = null

        panelRootOverlay?.let { overlay ->
            if (isPanelOverlayAttached) {
                try {
                    windowManager?.removeViewImmediate(overlay)
                } catch (_: Throwable) {
                    try { windowManager?.removeView(overlay) } catch (_: Throwable) {}
                }
            }
        }
        isPanelOverlayAttached = false
        panelRootOverlay = null
        panelMachineCard = null
        isPanelOpen = false
    }

    private fun createNotificationChannel() {
        ensureNotificationChannel(this)
    }

    private fun buildServiceNotification(): Notification {
        val clickIntent = Intent(this, ClipboardBridgeActivity::class.java)
        val pendingIntent = PendingIntent.getActivity(
            this,
            0,
            clickIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0)
        )

        val title = "OmniDrop Machine Tab Active"
        val desc = "Swipe or tap metal latch to open download space"

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(desc)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(pendingIntent)
            .build()
    }

    // -------------------------------------------------------------------------
    // 1. METAL LATCH EDGE TAB
    // -------------------------------------------------------------------------
    private fun initEdgeTab() {
        if (isTabViewAttached && tabRootView != null) return
        if (!hasOverlayPermission(this)) {
            val msg = "Display over other apps permission missing; skipping edge tab overlay attach."
            Log.w(TAG, msg)
            recordStartupDiagnostic(this, "initEdgeTab.overlay_permission", msg, null)
            return
        }
        val wm = windowManager ?: (getSystemService(Context.WINDOW_SERVICE) as? WindowManager).also {
            windowManager = it
        }
        if (wm == null) {
            val msg = "WindowManager unavailable during initEdgeTab"
            Log.e(TAG, msg)
            recordStartupDiagnostic(this, "initEdgeTab.window_manager", msg, null)
            return
        }

        val (tabWidth, tabHeight) = computeTabDimensions(floatingSize)

        val root = FrameLayout(this).apply {
            this.visibility = if (hideInsideAppEnabled && isOmniDropInForeground) View.GONE else View.VISIBLE
        }

        val latch = EdgeLatchTabView(this, isLeftEdge).apply {
            val lp = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
            this.layoutParams = lp
        }
        root.addView(latch)

        val layoutType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }

        val lp = WindowManager.LayoutParams(
            tabWidth,
            tabHeight,
            layoutType,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT
        ).apply {
            this.gravity = Gravity.TOP or Gravity.START
            this.x = if (isLeftEdge) 0 else (resources.displayMetrics.widthPixels - tabWidth)
            this.y = tabYPosition
        }

        setupTabTouchListener(root, lp)

        try {
            wm.addView(root, lp)
            tabRootView = root
            tabInnerFrame = latch
            tabLayoutParams = lp
            isTabViewAttached = true
            updateGestureExclusion(root)
        } catch (t: Throwable) {
            isTabViewAttached = false
            tabRootView = null
            tabInnerFrame = null
            tabLayoutParams = null
            val detail = formatThrowableDiagnostic("initEdgeTab.addView", t)
            Log.e(TAG, detail, t)
            recordStartupDiagnostic(this, "initEdgeTab.addView", detail, t)
        }
    }

    private fun updateGestureExclusion(view: View) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            view.post {
                val rect = Rect(0, 0, view.width, view.height)
                view.systemGestureExclusionRects = listOf(rect)
            }
        }
    }

    private fun setupTabTouchListener(view: View, lp: WindowManager.LayoutParams) {
        view.setOnTouchListener(object : View.OnTouchListener {
            private var initialX = 0
            private var initialY = 0
            private var touchStartX = 0f
            private var touchStartY = 0f
            private var touchStartTime = 0L

            override fun onTouch(v: View, event: MotionEvent): Boolean {
                val screenWidth = resources.displayMetrics.widthPixels
                val screenHeight = resources.displayMetrics.heightPixels
                val currentW = lp.width
                val currentH = lp.height

                when (event.action) {
                    MotionEvent.ACTION_DOWN -> {
                        resetIdleFade()
                        if (tabInnerFrame?.isFinishedOrFailed() == true) {
                            tabInnerFrame?.resetToIdle()
                        }
                        initialX = lp.x
                        initialY = lp.y
                        touchStartX = event.rawX
                        touchStartY = event.rawY
                        touchStartTime = System.currentTimeMillis()
                        return true
                    }
                    MotionEvent.ACTION_MOVE -> {
                        val dy = (event.rawY - touchStartY).toInt()
                        lp.y = (initialY + dy).coerceIn(40, (screenHeight - currentH - 80).coerceAtLeast(40))
                        windowManager?.updateViewLayout(v, lp)
                        return true
                    }
                    MotionEvent.ACTION_UP -> {
                        resetIdleFade()
                        val duration = System.currentTimeMillis() - touchStartTime
                        val totalDx = event.rawX - touchStartX
                        val totalDy = event.rawY - touchStartY

                        val isSwipeInward = if (isLeftEdge) {
                            totalDx > 30 && Math.abs(totalDy) < 80
                        } else {
                            totalDx < -30 && Math.abs(totalDy) < 80
                        }
                        val isTap = duration < 300 && Math.abs(totalDx) < 18 && Math.abs(totalDy) < 18

                        if (isSwipeInward || isTap) {
                            openPanel()
                            return true
                        }

                        // Snap to nearest edge
                        val finalCenterX = event.rawX
                        isLeftEdge = finalCenterX < (screenWidth / 2)
                        lp.x = if (isLeftEdge) 0 else (screenWidth - currentW)
                        tabYPosition = lp.y

                        prefs?.edit()?.apply {
                            this.putBoolean(PREF_TAB_IS_LEFT, isLeftEdge)
                            this.putString(PREF_FLOATING_SIDE, if (isLeftEdge) "left" else "right")
                            this.putInt(PREF_TAB_Y, tabYPosition)
                            this.apply()
                        }

                        tabInnerFrame?.setIsLeft(isLeftEdge)
                        windowManager?.updateViewLayout(v, lp)
                        updateGestureExclusion(v)
                        return true
                    }
                }
                return false
            }
        })
    }

    // -------------------------------------------------------------------------
    // 2. GAMING-STYLE TRANSLUCENT CHARCOAL OVERLAY PANEL
    // -------------------------------------------------------------------------
    private fun applyTabularDigits(tv: TextView) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            tv.fontFeatureSettings = "tnum"
        }
    }

    private fun initPanelOverlay() {
        if (isPanelOverlayAttached && panelRootOverlay != null) return
        if (!hasOverlayPermission(this)) {
            Log.w(TAG, "Display over other apps permission missing; skipping panel overlay attach.")
            return
        }
        val wm = windowManager ?: (getSystemService(Context.WINDOW_SERVICE) as? WindowManager).also {
            windowManager = it
        }
        if (wm == null) {
            val msg = "WindowManager unavailable during initPanelOverlay"
            Log.e(TAG, msg)
            recordStartupDiagnostic(this, "initPanelOverlay.window_manager", msg, null)
            return
        }

        val density = resources.displayMetrics.density
        val screenWidth = resources.displayMetrics.widthPixels
        val panelWidth = (screenWidth * 0.88f).toInt().coerceIn((320 * density).toInt(), (430 * density).toInt())

        val overlay = FrameLayout(this).apply {
            this.visibility = View.GONE
        }

        overlay.setOnTouchListener { _, event ->
            if (event.action == MotionEvent.ACTION_DOWN) {
                resetIdleFade()
                val card = panelMachineCard
                if (card != null) {
                    val location = IntArray(2)
                    card.getLocationOnScreen(location)
                    val cardX = location[0]
                    val cardY = location[1]
                    val cardW = card.width
                    val cardH = card.height
                    val touchX = event.rawX.toInt()
                    val touchY = event.rawY.toInt()

                    if (touchX < cardX || touchX > cardX + cardW || touchY < cardY || touchY > cardY + cardH) {
                        closePanel()
                        return@setOnTouchListener true
                    }
                }
            }
            false
        }

        val card = MachineCardView(this).apply {
            this.setPadding((14 * density).toInt(), (13 * density).toInt(), (14 * density).toInt(), (14 * density).toInt())
        }
        panelMachineCard = card

        val cardLp = FrameLayout.LayoutParams(panelWidth, FrameLayout.LayoutParams.WRAP_CONTENT).apply {
            this.gravity = if (isLeftEdge) (Gravity.START or Gravity.CENTER_VERTICAL) else (Gravity.END or Gravity.CENTER_VERTICAL)
            this.setMargins((10 * density).toInt(), (20 * density).toInt(), (10 * density).toInt(), (20 * density).toInt())
        }
        overlay.addView(card, cardLp)

        buildMachineContent(card, density)

        val layoutType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }

        val overlayLp = WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.MATCH_PARENT,
            layoutType,
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        )

        try {
            wm.addView(overlay, overlayLp)
            panelRootOverlay = overlay
            isPanelOverlayAttached = true
        } catch (t: Throwable) {
            isPanelOverlayAttached = false
            panelRootOverlay = null
            panelMachineCard = null
            val detail = formatThrowableDiagnostic("initPanelOverlay.addView", t)
            Log.e(TAG, detail, t)
            recordStartupDiagnostic(this, "initPanelOverlay.addView", detail, t)
        }
    }

    private fun buildMachineContent(card: MachineCardView, density: Float) {
        val displayFont = Typeface.create("sans-serif-medium", Typeface.BOLD)
        val mediumFont = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        val bodyFont = Typeface.create("sans-serif", Typeface.NORMAL)

        val rootScroll = ScrollView(this).apply {
            this.isVerticalScrollBarEnabled = false
            this.overScrollMode = View.OVER_SCROLL_NEVER
        }
        val content = LinearLayout(this).apply {
            this.orientation = LinearLayout.VERTICAL
        }
        rootScroll.addView(content)
        card.addView(rootScroll)

        // --- 1. GAMING OVERLAY HEADER BAR ---
        val header = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
            this.setPadding(0, 0, 0, (10 * density).toInt())
        }

        val brandBadge = FrameLayout(this).apply {
            val blp = LinearLayout.LayoutParams((26 * density).toInt(), (26 * density).toInt()).apply {
                this.rightMargin = (8 * density).toInt()
            }
            this.layoutParams = blp
            this.background = GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                intArrayOf(Color.parseColor("#FF6D38"), Color.parseColor("#E64A19"))
            ).apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 8 * density
                this.setStroke((1 * density).toInt(), Color.parseColor("#55FFFFFF"))
            }
            val bolt = TextView(this@FloatingBubbleService).apply {
                this.text = "⚡"
                this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                this.setTextColor(Color.WHITE)
                this.gravity = Gravity.CENTER
                this.includeFontPadding = false
                this.layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
            }
            this.addView(bolt)
        }

        val titleCol = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
            this.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

        val titleTv = TextView(this).apply {
            this.text = "OmniDrop"
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f)
            this.typeface = displayFont
            this.setTextColor(Color.parseColor("#F8FAFC"))
            this.letterSpacing = 0.01f
            this.setSingleLine(true)
            this.maxLines = 1
            this.ellipsize = TextUtils.TruncateAt.END
            this.includeFontPadding = false
            val tlp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.rightMargin = (8 * density).toInt()
            }
            this.layoutParams = tlp
        }

        // Active Server Pill right in the top bar
        val activeServerPill = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
            this.setPadding((7 * density).toInt(), (3 * density).toInt(), (8 * density).toInt(), (3 * density).toInt())
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 999f * density
                this.setColor(Color.parseColor("#242834"))
                this.setStroke((1 * density).toInt(), Color.parseColor("#26FFFFFF"))
            }
        }
        val activeLed = View(this).apply {
            val dlp = LinearLayout.LayoutParams((6.5f * density).toInt(), (6.5f * density).toInt()).apply {
                this.rightMargin = (5 * density).toInt()
            }
            this.layoutParams = dlp
            this.background = createCircleDrawable(Color.parseColor("#FF5722"))
        }
        activeServerLedDot = activeLed
        val activeTv = TextView(this).apply {
            this.text = "PRIMARY"
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 9.5f)
            this.typeface = displayFont
            this.letterSpacing = 0.05f
            this.setTextColor(Color.parseColor("#FF8A65"))
            this.setSingleLine(true)
            this.maxLines = 1
            this.ellipsize = TextUtils.TruncateAt.END
            this.includeFontPadding = false
        }
        activeServerStatusText = activeTv
        activeServerPill.addView(activeLed)
        activeServerPill.addView(activeTv)

        titleCol.addView(titleTv)
        titleCol.addView(activeServerPill)

        header.addView(brandBadge)
        header.addView(titleCol)

        fun makeHeaderIconControl(label: String, onClick: () -> Unit): TextView {
            return TextView(this).apply {
                this.text = label
                this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                this.typeface = displayFont
                this.setTextColor(Color.parseColor("#CBD5E1"))
                this.gravity = Gravity.CENTER
                this.includeFontPadding = false
                this.background = GradientDrawable().apply {
                    this.shape = GradientDrawable.RECTANGLE
                    this.cornerRadius = 10 * density
                    this.setColor(Color.parseColor("#222632"))
                    this.setStroke((1 * density).toInt(), Color.parseColor("#24FFFFFF"))
                }
                this.setOnTouchListener { v, event ->
                    when (event.action) {
                        MotionEvent.ACTION_DOWN -> {
                            v.scaleX = 0.92f
                            v.scaleY = 0.92f
                        }
                        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                            v.scaleX = 1f
                            v.scaleY = 1f
                        }
                    }
                    false
                }
                this.setOnClickListener { onClick() }
            }
        }

        // Expand/Collapse Control
        val compactBtn = makeHeaderIconControl(if (isCompactMode) "▾" else "▴") {
            isCompactMode = !isCompactMode
            prefs?.edit()?.apply {
                this.putBoolean(PREF_PANEL_COMPACT, isCompactMode)
                this.apply()
            }
            applyCompactModeUI()
        }.apply {
            this.contentDescription = "Expand or collapse details"
            this.layoutParams = LinearLayout.LayoutParams((30 * density).toInt(), (30 * density).toInt()).apply {
                this.rightMargin = (6 * density).toInt()
            }
        }
        compactToggleBtn = compactBtn
        header.addView(compactBtn)

        // Close Overlay Control
        val closeBtn = makeHeaderIconControl("✕") { closePanel() }.apply {
            this.contentDescription = "Close overlay"
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            this.layoutParams = LinearLayout.LayoutParams((30 * density).toInt(), (30 * density).toInt())
        }
        header.addView(closeBtn)
        content.addView(header)

        // --- 2. SERVER CORE CARD (ALWAYS VISIBLE) ---
        val serverCoreCard = LinearLayout(this).apply {
            this.orientation = LinearLayout.VERTICAL
            this.setPadding((12 * density).toInt(), (10 * density).toInt(), (12 * density).toInt(), (10 * density).toInt())
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 15 * density
                this.setColor(Color.parseColor("#CC1B1F29"))
                this.setStroke((1 * density).toInt(), Color.parseColor("#22FFFFFF"))
            }
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.bottomMargin = (9 * density).toInt()
            }
        }

        val serverCoreTop = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
        }

        val reactor = ServerReactorView(this).apply {
            val sizePx = (70 * density).toInt()
            this.layoutParams = LinearLayout.LayoutParams(sizePx, sizePx).apply {
                this.rightMargin = (12 * density).toInt()
            }
        }
        serverReactorView = reactor
        serverCoreTop.addView(reactor)

        val coreInfoCol = LinearLayout(this).apply {
            this.orientation = LinearLayout.VERTICAL
            this.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

        // Keep-Alive status header line
        val kaStateRow = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, (18 * density).toInt())
        }
        val kaLed = View(this).apply {
            this.layoutParams = LinearLayout.LayoutParams((7 * density).toInt(), (7 * density).toInt()).apply {
                this.rightMargin = (6 * density).toInt()
            }
            this.background = createCircleDrawable(Color.parseColor("#10B981"))
        }
        keepAliveLedDot = kaLed
        val kaStateTv = TextView(this).apply {
            this.text = "Keep-Alive ON"
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            this.typeface = displayFont
            this.setTextColor(Color.parseColor("#F8FAFC"))
            this.setSingleLine(true)
            this.maxLines = 1
            this.ellipsize = TextUtils.TruncateAt.END
            this.includeFontPadding = false
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        }
        keepAliveStateLabel = kaStateTv
        kaStateRow.addView(kaLed)
        kaStateRow.addView(kaStateTv)
        coreInfoCol.addView(kaStateRow)

        fun makeCoreMetricLine(defaultText: String, colorHex: String): TextView {
            return TextView(this).apply {
                this.text = defaultText
                this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
                this.typeface = mediumFont
                this.setTextColor(Color.parseColor(colorHex))
                this.setSingleLine(true)
                this.maxLines = 1
                this.ellipsize = TextUtils.TruncateAt.END
                this.includeFontPadding = false
                applyTabularDigits(this)
                this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, (16 * density).toInt()).apply {
                    this.topMargin = (2 * density).toInt()
                }
            }
        }

        val lastPingTv = makeCoreMetricLine("Last ping --:-- · --", "#9CA3AF")
        keepAliveLastPingLine = lastPingTv
        coreInfoCol.addView(lastPingTv)

        val nextPingTv = makeCoreMetricLine("Next ping --:--", "#FF8A65")
        keepAliveNextPingLine = nextPingTv
        coreInfoCol.addView(nextPingTv)

        val awakeForTv = makeCoreMetricLine("Awake for --", "#34D399")
        keepAliveAwakeForLine = awakeForTv
        coreInfoCol.addView(awakeForTv)

        serverCoreTop.addView(coreInfoCol)
        serverCoreCard.addView(serverCoreTop)

        // Sleek Orange Pill Wake Action Button
        val wakeBtn = createMechanicalButton(
            text = "Wake Now",
            density = density,
            isAccent = true,
            isCompact = true,
            onClick = { triggerWakeNowPing() }
        ) as TextView
        wakeBtn.apply {
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, (32 * density).toInt()).apply {
                this.topMargin = (9 * density).toInt()
            }
            this.setSingleLine(true)
            this.maxLines = 1
        }
        wakeNowBtn = wakeBtn
        serverCoreCard.addView(wakeBtn)

        content.addView(serverCoreCard)

        // --- 3. CLIPBOARD HINT BANNER ---
        val clipChip = TextView(this).apply {
            this.text = "Link detected — Tap to download"
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            this.typeface = displayFont
            this.setTextColor(Color.parseColor("#FFAB91"))
            this.gravity = Gravity.CENTER
            this.setSingleLine(true)
            this.maxLines = 1
            this.ellipsize = TextUtils.TruncateAt.END
            this.includeFontPadding = false
            this.setPadding((12 * density).toInt(), (7 * density).toInt(), (12 * density).toInt(), (7 * density).toInt())
            this.visibility = View.GONE
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 11 * density
                this.setColor(Color.parseColor("#2BFF5722"))
                this.setStroke((1 * density).toInt(), Color.parseColor("#80FF5722"))
            }
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.bottomMargin = (7 * density).toInt()
            }
            this.setOnTouchListener { v, event ->
                when (event.action) {
                    MotionEvent.ACTION_DOWN -> {
                        v.scaleX = 0.98f
                        v.scaleY = 0.98f
                    }
                    MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                        v.scaleX = 1f
                        v.scaleY = 1f
                    }
                }
                false
            }
            this.setOnClickListener {
                resetIdleFade()
                val detected = clipboardDetectedUrl
                if (!detected.isNullOrBlank()) {
                    this.visibility = View.GONE
                    clipboardDetectedUrl = null
                    linkEditText?.setText(detected)
                    updateSmartKeyUI()
                    enqueueOrStartDownload(detected, isManual = true)
                }
            }
        }
        clipboardHintChip = clipChip
        content.addView(clipChip)

        // --- 4. REDESIGNED PASTE-LINK INPUT & ACTION PILL ---
        val inputContainer = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
            this.setPadding((12 * density).toInt(), (5 * density).toInt(), (5 * density).toInt(), (5 * density).toInt())
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 14 * density
                this.setColor(Color.parseColor("#E6191D26"))
                this.setStroke((1.2f * density).toInt(), Color.parseColor("#2BFFFFFF"))
            }
        }

        val edit = EditText(this).apply {
            this.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                this.rightMargin = (6 * density).toInt()
            }
            this.hint = "Paste TikTok, YT, IG, FB link..."
            this.setHintTextColor(Color.parseColor("#747D8F"))
            this.setTextColor(Color.parseColor("#F8FAFC"))
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            this.typeface = bodyFont
            this.background = null
            this.setPadding(0, (4 * density).toInt(), 0, (4 * density).toInt())
            this.setSingleLine(true)
            this.ellipsize = TextUtils.TruncateAt.END
        }
        linkEditText = edit
        inputContainer.addView(edit)

        val retry = createMechanicalButton(
            text = "Retry",
            density = density,
            isCompact = true,
            onClick = { handleRetryButtonClick() }
        ).apply {
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 10 * density
                this.setColor(Color.parseColor("#332210"))
                this.setStroke((1 * density).toInt(), Color.parseColor("#F59E0B"))
            }
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, (32 * density).toInt()).apply {
                this.rightMargin = (5 * density).toInt()
            }
            this.visibility = View.GONE
        }
        retryBtn = retry
        inputContainer.addView(retry)

        val smartBtn = TextView(this).apply {
            this.text = "Paste"
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            this.typeface = displayFont
            this.setTextColor(Color.WHITE)
            this.gravity = Gravity.CENTER
            this.includeFontPadding = false
            this.setSingleLine(true)
            this.maxLines = 1
            this.setPadding((14 * density).toInt(), 0, (14 * density).toInt(), 0)
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, (32 * density).toInt())
            this.background = GradientDrawable(
                GradientDrawable.Orientation.LEFT_RIGHT,
                intArrayOf(Color.parseColor("#FF5722"), Color.parseColor("#E64A19"))
            ).apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 10 * density
                this.setStroke((1 * density).toInt(), Color.parseColor("#44FFFFFF"))
            }
            this.setOnTouchListener { v, event ->
                when (event.action) {
                    MotionEvent.ACTION_DOWN -> {
                        v.scaleX = 0.95f
                        v.scaleY = 0.95f
                    }
                    MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                        v.scaleX = 1f
                        v.scaleY = 1f
                    }
                }
                false
            }
            this.setOnClickListener { handleSmartKeyClick() }
        }
        smartKeyBtn = smartBtn
        inputContainer.addView(smartBtn)

        val dlBtn = createMechanicalButton(
            text = "Get",
            density = density,
            isAccent = true,
            isCompact = true,
            onClick = {
                val url = linkEditText?.text?.toString()?.trim()
                if (!url.isNullOrBlank()) {
                    enqueueOrStartDownload(url, isManual = true)
                }
            }
        ).apply {
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, (32 * density).toInt()).apply {
                this.leftMargin = (5 * density).toInt()
            }
            this.visibility = if (autoDownloadEnabled) View.GONE else View.VISIBLE
        }
        manualDownloadBtn = dlBtn
        inputContainer.addView(dlBtn)

        content.addView(inputContainer)

        edit.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                lastTypingTimestamp = System.currentTimeMillis()
                autoClearRunnable?.let { mainHandler.removeCallbacks(it) }
            }
            override fun afterTextChanged(s: Editable?) {
                updateSmartKeyUI()
                refreshClipboardHintChip()
                val text = s?.toString()?.trim() ?: ""
                if (text.isNotBlank() && retryBtn?.visibility == View.VISIBLE && text != lastFailedUrl) {
                    retryBtn?.visibility = View.GONE
                }
                val supportedUrl = extractSupportedUrl(text)
                if (supportedUrl != null && autoDownloadEnabled && !isDownloading) {
                    enqueueOrStartDownload(supportedUrl, isManual = false)
                }
            }
        })

        // --- 5. ANIMATED DOWNLOAD PROGRESS CARD ---
        val progLayout = LinearLayout(this).apply {
            this.orientation = LinearLayout.VERTICAL
            this.visibility = View.GONE
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.topMargin = (9 * density).toInt()
            }
            this.setPadding((12 * density).toInt(), (10 * density).toInt(), (12 * density).toInt(), (10 * density).toInt())
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 14 * density
                this.setColor(Color.parseColor("#CC1B1F29"))
                this.setStroke((1 * density).toInt(), Color.parseColor("#26FFFFFF"))
            }
        }
        progressContainer = progLayout

        val progHeader = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
        }
        val statusTv = TextView(this).apply {
            this.text = "Connecting..."
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            this.typeface = mediumFont
            this.setTextColor(Color.parseColor("#F1F5F9"))
            this.setSingleLine(true)
            this.maxLines = 1
            this.ellipsize = TextUtils.TruncateAt.END
            this.includeFontPadding = false
            this.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                this.rightMargin = (8 * density).toInt()
            }
        }
        progressStatusText = statusTv
        val speedProgTv = TextView(this).apply {
            this.text = ""
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            this.typeface = displayFont
            this.setTextColor(Color.parseColor("#FF8A65"))
            this.setSingleLine(true)
            this.maxLines = 1
            this.includeFontPadding = false
            applyTabularDigits(this)
        }
        progressSpeedText = speedProgTv
        progHeader.addView(statusTv)
        progHeader.addView(speedProgTv)
        progLayout.addView(progHeader)

        val segBar = SegmentedProgressBar(this).apply {
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, (8 * density).toInt()).apply {
                this.topMargin = (8 * density).toInt()
                this.bottomMargin = (4 * density).toInt()
            }
        }
        segmentedProgressBar = segBar
        progLayout.addView(segBar)

        val finishedRow = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.END
            this.visibility = View.GONE
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.topMargin = (6 * density).toInt()
            }
        }
        finishedActionsLayout = finishedRow

        val openBtn = createMechanicalButton(
            text = "Open Video",
            density = density,
            isAccent = true,
            isCompact = true,
            onClick = { openFinishedVideo() }
        )
        val dismissBtn = createMechanicalButton(
            text = "Dismiss",
            density = density,
            isCompact = true,
            onClick = {
                progressContainer?.visibility = View.GONE
                finishedActionsLayout?.visibility = View.GONE
            }
        ).apply {
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.leftMargin = (6 * density).toInt()
            }
        }
        finishedRow.addView(openBtn)
        finishedRow.addView(dismissBtn)
        progLayout.addView(finishedRow)

        content.addView(progLayout)

        // --- 6. COLLAPSIBLE BODY (hidden in compact mode) ---
        val bodyContainer = LinearLayout(this).apply {
            this.orientation = LinearLayout.VERTICAL
            this.visibility = if (isCompactMode) View.GONE else View.VISIBLE
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.topMargin = (9 * density).toInt()
            }
        }
        collapsibleBodyContainer = bodyContainer

        // Speed Gauge + Server/Network/Traffic Mini-Cards Row
        val statusBoard = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.bottomMargin = (8 * density).toInt()
            }
        }

        // Left: Download Speed Card
        val gaugeCard = FrameLayout(this).apply {
            this.setPadding((6 * density).toInt(), (8 * density).toInt(), (6 * density).toInt(), (6 * density).toInt())
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 14 * density
                this.setColor(Color.parseColor("#CC1B1F29"))
                this.setStroke((1 * density).toInt(), Color.parseColor("#20FFFFFF"))
            }
            this.layoutParams = LinearLayout.LayoutParams((88 * density).toInt(), (78 * density).toInt()).apply {
                this.rightMargin = (8 * density).toInt()
            }
        }
        val arcGauge = SpeedArcGaugeView(this).apply {
            this.layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        }
        speedArcGaugeView = arcGauge
        gaugeCard.addView(arcGauge)
        statusBoard.addView(gaugeCard)

        // Right: Two Stacked Telemetry Mini-Cards
        val telemetryCol = LinearLayout(this).apply {
            this.orientation = LinearLayout.VERTICAL
            this.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

        // Mini-card 1: Server & Network Status
        val statusPairRow = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.bottomMargin = (6 * density).toInt()
            }
        }

        fun makeMetricTile(marginRightDp: Int): LinearLayout {
            return LinearLayout(this).apply {
                this.orientation = LinearLayout.VERTICAL
                this.setPadding((9 * density).toInt(), (6 * density).toInt(), (9 * density).toInt(), (6 * density).toInt())
                this.background = GradientDrawable().apply {
                    this.shape = GradientDrawable.RECTANGLE
                    this.cornerRadius = 12 * density
                    this.setColor(Color.parseColor("#CC1B1F29"))
                    this.setStroke((1 * density).toInt(), Color.parseColor("#1EFFFFFF"))
                }
                this.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    if (marginRightDp > 0) this.rightMargin = (marginRightDp * density).toInt()
                }
            }
        }

        // Server tile
        val srvTile = makeMetricTile(6)
        val srvLabelRow = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
        }
        val sLed = View(this).apply {
            this.layoutParams = LinearLayout.LayoutParams((6 * density).toInt(), (6 * density).toInt()).apply {
                this.rightMargin = (5 * density).toInt()
            }
            this.background = createCircleDrawable(Color.parseColor("#EF4444"))
        }
        serverLedDot = sLed
        val sLabel = TextView(this).apply {
            this.text = "SERVER"
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 8.5f)
            this.typeface = displayFont
            this.letterSpacing = 0.06f
            this.setTextColor(Color.parseColor("#9CA3AF"))
            this.setSingleLine(true)
            this.includeFontPadding = false
        }
        srvLabelRow.addView(sLed)
        srvLabelRow.addView(sLabel)
        val sVal = TextView(this).apply {
            this.text = "OFF"
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            this.typeface = displayFont
            this.setTextColor(Color.parseColor("#F8FAFC"))
            this.setSingleLine(true)
            this.maxLines = 1
            this.ellipsize = TextUtils.TruncateAt.END
            this.includeFontPadding = false
            applyTabularDigits(this)
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.topMargin = (2 * density).toInt()
            }
        }
        serverStatusText = sVal
        srvTile.addView(srvLabelRow)
        srvTile.addView(sVal)
        statusPairRow.addView(srvTile)

        // Network tile
        val netTile = makeMetricTile(0)
        val netLabelRow = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
        }
        val nLed = View(this).apply {
            this.layoutParams = LinearLayout.LayoutParams((6 * density).toInt(), (6 * density).toInt()).apply {
                this.rightMargin = (5 * density).toInt()
            }
            this.background = createCircleDrawable(Color.parseColor("#10B981"))
        }
        netLedDot = nLed
        val nLabel = TextView(this).apply {
            this.text = "NETWORK"
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 8.5f)
            this.typeface = displayFont
            this.letterSpacing = 0.06f
            this.setTextColor(Color.parseColor("#9CA3AF"))
            this.setSingleLine(true)
            this.includeFontPadding = false
        }
        netLabelRow.addView(nLed)
        netLabelRow.addView(nLabel)
        val nVal = TextView(this).apply {
            this.text = "—"
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            this.typeface = displayFont
            this.setTextColor(Color.parseColor("#F8FAFC"))
            this.setSingleLine(true)
            this.maxLines = 1
            this.ellipsize = TextUtils.TruncateAt.END
            this.includeFontPadding = false
            applyTabularDigits(this)
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.topMargin = (2 * density).toInt()
            }
        }
        netStatusText = nVal
        netTile.addView(netLabelRow)
        netTile.addView(nVal)
        statusPairRow.addView(netTile)
        telemetryCol.addView(statusPairRow)

        // Mini-card 2: Down / Up / Queue
        val trafficTile = LinearLayout(this).apply {
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
            this.setPadding((9 * density).toInt(), (6 * density).toInt(), (9 * density).toInt(), (6 * density).toInt())
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 12 * density
                this.setColor(Color.parseColor("#CC1B1F29"))
                this.setStroke((1 * density).toInt(), Color.parseColor("#1EFFFFFF"))
            }
        }

        fun makeTrafficStat(label: String, defaultVal: String, colorHex: String, weight: Float): Pair<LinearLayout, TextView> {
            val col = LinearLayout(this).apply {
                this.orientation = LinearLayout.VERTICAL
                this.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, weight)
            }
            val lbl = TextView(this).apply {
                this.text = label
                this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 8f)
                this.typeface = displayFont
                this.letterSpacing = 0.05f
                this.setTextColor(Color.parseColor("#7C8596"))
                this.setSingleLine(true)
                this.includeFontPadding = false
            }
            val v = TextView(this).apply {
                this.text = defaultVal
                this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
                this.typeface = displayFont
                this.setTextColor(Color.parseColor(colorHex))
                this.setSingleLine(true)
                this.maxLines = 1
                this.ellipsize = TextUtils.TruncateAt.END
                this.includeFontPadding = false
                applyTabularDigits(this)
            }
            col.addView(lbl)
            col.addView(v)
            return Pair(col, v)
        }

        val (dnCol, dnVal) = makeTrafficStat("DN", "0 B/s", "#FF8A65", 1.15f)
        trafficDnText = dnVal
        val (upCol, upVal) = makeTrafficStat("UP", "0 B/s", "#E2E8F0", 1.15f)
        trafficUpText = upVal
        val (qCol, queueTv) = makeTrafficStat("QUEUE", "0", "#9CA3AF", 0.7f)
        queueStatusText = queueTv

        trafficTile.addView(dnCol)
        trafficTile.addView(upCol)
        trafficTile.addView(qCol)
        telemetryCol.addView(trafficTile)

        statusBoard.addView(telemetryCol)
        bodyContainer.addView(statusBoard)

        // Latency Graph Card
        val graph = PingGraphView(this).apply {
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, (50 * density).toInt()).apply {
                this.bottomMargin = (8 * density).toInt()
            }
        }
        pingGraphView = graph
        bodyContainer.addView(graph)

        // Today Stats Card (real stats only; hidden when none)
        val statsTv = TextView(this).apply {
            this.text = ""
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            this.typeface = mediumFont
            this.setTextColor(Color.parseColor("#CBD5E1"))
            this.setSingleLine(true)
            this.maxLines = 1
            this.ellipsize = TextUtils.TruncateAt.END
            this.includeFontPadding = false
            applyTabularDigits(this)
            this.setPadding((11 * density).toInt(), (7 * density).toInt(), (11 * density).toInt(), (7 * density).toInt())
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 11 * density
                this.setColor(Color.parseColor("#CC1B1F29"))
                this.setStroke((1 * density).toInt(), Color.parseColor("#1EFFFFFF"))
            }
            this.visibility = View.GONE
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.bottomMargin = (8 * density).toInt()
            }
        }
        todayStatsText = statsTv
        bodyContainer.addView(statsTv)

        // Clean Auto Download Toggle Row
        bodyContainer.addView(createAutoDownloadSlimRow(density))

        content.addView(bodyContainer)

        updateKeepAliveUI()
        refreshTodayStatsUI()
        updateSmartKeyUI()
        updateQueueUI()
    }

    private fun applyCompactModeUI() {
        collapsibleBodyContainer?.visibility = if (isCompactMode) View.GONE else View.VISIBLE
        compactToggleBtn?.text = if (isCompactMode) "▾" else "▴"
    }

    private fun triggerWakeNowPing() {
        resetIdleFade()
        if (backendUrl.trim().isBlank()) {
            keepAliveLastStatus = "OFFLINE"
            serverState = "OFF"
            updateKeepAliveUI()
            updateInstrumentUI()
            return
        }
        isKeepAlivePinging = true
        keepAlivePingStartedAt = System.currentTimeMillis()
        keepAliveLastStatus = "WAKING"
        serverState = "WAKING"
        updateKeepAliveUI()
        updateInstrumentUI()
        keepAliveHandler?.let { handler ->
            handler.removeCallbacks(keepAliveRunnable)
            handler.post {
                performKeepAlivePing(isManualWake = true)
            }
        }
    }

    private fun refreshTodayStatsUI() {
        val tv = todayStatsText ?: return
        try {
            val summary = VideoDownloaderPlugin.getTodayStatsSummary(this)
            val hasStats = summary.optBoolean("hasStats", false)
            if (!hasStats) {
                tv.visibility = View.GONE
                return
            }
            val count = summary.optLong("todayDownloads", 0L)
            val bytes = summary.optLong("todayBytes", 0L)
            val sizeStr = when {
                bytes >= 1024L * 1024L * 1024L -> String.format(Locale.US, "%.1f GB", bytes / (1024.0 * 1024.0 * 1024.0))
                bytes >= 1024L * 1024L -> String.format(Locale.US, "%.0f MB", bytes / (1024.0 * 1024.0))
                bytes > 0L -> String.format(Locale.US, "%.0f KB", bytes / 1024.0)
                else -> "0 MB"
            }
            val unit = if (count == 1L) "download" else "downloads"
            tv.text = "Today: $count $unit · $sizeStr"
            tv.visibility = View.VISIBLE
        } catch (_: Throwable) {
            tv.visibility = View.GONE
        }
    }

    private fun refreshClipboardHintChip() {
        val chip = clipboardHintChip ?: return
        try {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clip: ClipData? = cm.primaryClip
            val clipText = if (clip != null && clip.itemCount > 0) {
                clip.getItemAt(0)?.coerceToText(this)?.toString()
            } else {
                null
            }
            val supported = extractSupportedUrl(clipText)
            if (supported == null) {
                clipboardDetectedUrl = null
                chip.visibility = View.GONE
                return
            }
            val norm = VideoDownloaderPlugin.normalizeUrl(supported)
            val currentInputUrl = linkEditText?.text?.toString()?.trim()?.let { extractSupportedUrl(it) }
            val inFlight = VideoDownloaderPlugin.inFlightDownloads.containsKey(norm) || (norm == activeNormalizedUrl && isDownloading)
            val alreadyDownloaded = VideoDownloaderPlugin.checkDuplicateDownload(this, norm) != null
            if (!inFlight && !alreadyDownloaded && currentInputUrl != norm) {
                clipboardDetectedUrl = norm
                chip.visibility = View.VISIBLE
            } else {
                clipboardDetectedUrl = null
                chip.visibility = View.GONE
            }
        } catch (_: Throwable) {
            clipboardDetectedUrl = null
            chip.visibility = View.GONE
        }
    }

    private fun updateSmartKeyUI() {
        val btn = smartKeyBtn ?: return
        val density = resources.displayMetrics.density
        val text = linkEditText?.text?.toString()?.trim() ?: ""

        if (isDownloading) {
            btn.text = "Cancel"
            btn.setTextColor(Color.WHITE)
            btn.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 10 * density
                this.setColor(Color.parseColor("#7F1D1D"))
                this.setStroke((1 * density).toInt(), Color.parseColor("#EF4444"))
            }
        } else if (text.isNotEmpty()) {
            btn.text = "Clear"
            btn.setTextColor(Color.parseColor("#FDE68A"))
            btn.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 10 * density
                this.setColor(Color.parseColor("#2E2312"))
                this.setStroke((1 * density).toInt(), Color.parseColor("#F59E0B"))
            }
        } else {
            btn.text = "Paste"
            btn.setTextColor(Color.WHITE)
            btn.background = GradientDrawable(
                GradientDrawable.Orientation.LEFT_RIGHT,
                intArrayOf(Color.parseColor("#FF5722"), Color.parseColor("#E64A19"))
            ).apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 10 * density
                this.setStroke((1 * density).toInt(), Color.parseColor("#44FFFFFF"))
            }
        }
    }

    private fun handleSmartKeyClick() {
        resetIdleFade()
        if (isDownloading) {
            cancelCurrentDownload()
        } else if (!linkEditText?.text.isNullOrBlank()) {
            // CLEAR state
            linkEditText?.setText("")
            progressContainer?.visibility = View.GONE
            finishedActionsLayout?.visibility = View.GONE
            progressStatusText?.text = ""
            progressSpeedText?.text = ""
            segmentedProgressBar?.setProgress(0)
            currentDownloadSpeedMb = 0.0
            speedArcGaugeView?.setSpeedMb(0f)
            retryBtn?.visibility = View.GONE
            lastFailedUrl = null
            tabInnerFrame?.resetToIdle()
            panelMachineCard?.setGlowColor(Color.parseColor("#2BFFFFFF"))
            updateSmartKeyUI()
            refreshClipboardHintChip()
        } else {
            // PASTE state
            handlePasteButtonClick()
        }
    }

    private fun handleRetryButtonClick() {
        resetIdleFade()
        val urlToRetry = lastFailedUrl ?: linkEditText?.text?.toString()?.trim()
        if (!urlToRetry.isNullOrBlank()) {
            retryBtn?.visibility = View.GONE
            enqueueOrStartDownload(urlToRetry, isManual = true, force = true)
        }
    }

    private fun cancelCurrentDownload() {
        isDownloadCancelled = true
        isWaitingForBytes = false
        wakeRetryStatusText = null
        mainHandler.removeCallbacks(downloadWaitTimerRunnable)
        activeDownloadControl?.cancelled?.set(true)
        if (activeDownloadNotifId > 0) {
            NotificationHelper.cancelNotification(this, activeDownloadNotifId)
            activeDownloadNotifId = -1
        }
        try { activeDownloadOutputStream?.close() } catch (_: Exception) {}
        val connToAbort = activeDownloadConnection
        activeDownloadConnection = null
        if (connToAbort != null) {
            Thread {
                try { connToAbort.disconnect() } catch (_: Throwable) {}
            }.start()
        }
        activeTargetPartFile?.let { part ->
            try { if (part.exists()) part.delete() } catch (_: Exception) {}
        }
        activeTargetPartFile = null
        activeTargetUri?.let { uri ->
            if (uri.scheme == "file") {
                try { uri.path?.let { p -> File(p).delete() } } catch (_: Exception) {}
            } else {
                try { contentResolver.delete(uri, null, null) } catch (_: Exception) {}
            }
        }
        activeNormalizedUrl?.let { url ->
            VideoDownloaderPlugin.activeDownloadControls.remove(url)
            VideoDownloaderPlugin.inFlightDownloads.remove(url)
        }
        activeDownloadControl = null
        isDownloading = false
        currentDownloadSpeedMb = 0.0
        mainHandler.post {
            progressStatusText?.text = "Cancelled"
            progressSpeedText?.text = ""
            segmentedProgressBar?.setProgress(0)
            speedArcGaugeView?.setSpeedMb(0f)
            tabInnerFrame?.resetToIdle()
            panelMachineCard?.setGlowColor(Color.parseColor("#2BFFFFFF"))
            updateSmartKeyUI()
            refreshClipboardHintChip()
            resetIdleFade()
            processNextInQueue()
        }
    }

    private fun createAutoDownloadSlimRow(density: Float): View {
        return LinearLayout(this).apply {
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
            this.orientation = LinearLayout.HORIZONTAL
            this.gravity = Gravity.CENTER_VERTICAL
            this.setPadding((12 * density).toInt(), (9 * density).toInt(), (12 * density).toInt(), (9 * density).toInt())

            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 14 * density
                this.setColor(Color.parseColor("#CC1B1F29"))
                this.setStroke((1 * density).toInt(), Color.parseColor("#22FFFFFF"))
            }

            val labelCol = LinearLayout(this@FloatingBubbleService).apply {
                this.orientation = LinearLayout.VERTICAL
                this.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    this.rightMargin = (8 * density).toInt()
                }
            }

            val t1 = TextView(this@FloatingBubbleService).apply {
                this.text = "Auto Download"
                this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                this.typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
                this.setTextColor(Color.parseColor("#F8FAFC"))
                this.setSingleLine(true)
                this.maxLines = 1
                this.includeFontPadding = false
            }
            val sub = TextView(this@FloatingBubbleService).apply {
                this.text = "Capture supported links on paste or open"
                this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 9.5f)
                this.typeface = Typeface.create("sans-serif", Typeface.NORMAL)
                this.setTextColor(Color.parseColor("#7C8596"))
                this.setSingleLine(true)
                this.maxLines = 1
                this.ellipsize = TextUtils.TruncateAt.END
                this.includeFontPadding = false
            }
            labelCol.addView(t1)
            labelCol.addView(sub)

            val statusLabel = TextView(this@FloatingBubbleService).apply {
                this.text = if (autoDownloadEnabled) "ON" else "OFF"
                this.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
                this.typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
                this.setTextColor(if (autoDownloadEnabled) Color.parseColor("#FF8A65") else Color.parseColor("#9CA3AF"))
                this.setSingleLine(true)
                this.maxLines = 1
                this.includeFontPadding = false
                this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                    this.rightMargin = (8 * density).toInt()
                }
            }
            autoDownloadToggleText = statusLabel

            val switchTrack = FrameLayout(this@FloatingBubbleService).apply {
                this.layoutParams = LinearLayout.LayoutParams((42 * density).toInt(), (22 * density).toInt())
                this.background = GradientDrawable().apply {
                    this.shape = GradientDrawable.RECTANGLE
                    this.cornerRadius = 999f * density
                    this.setColor(if (autoDownloadEnabled) Color.parseColor("#FF5722") else Color.parseColor("#2B3140"))
                    this.setStroke(
                        (1 * density).toInt(),
                        if (autoDownloadEnabled) Color.parseColor("#55FFFFFF") else Color.parseColor("#2EFFFFFF")
                    )
                }
            }
            autoDownloadSwitchTrack = switchTrack

            val thumb = View(this@FloatingBubbleService).apply {
                val thumbSize = (16 * density).toInt()
                val marginPx = (3 * density).toInt()
                this.layoutParams = FrameLayout.LayoutParams(thumbSize, thumbSize).apply {
                    this.gravity = Gravity.CENTER_VERTICAL or (if (autoDownloadEnabled) Gravity.END else Gravity.START)
                    this.setMargins(marginPx, 0, marginPx, 0)
                }
                this.background = createCircleDrawable(Color.WHITE)
            }
            autoDownloadToggleLed = thumb
            switchTrack.addView(thumb)

            this.addView(labelCol)
            this.addView(statusLabel)
            this.addView(switchTrack)

            this.setOnTouchListener { v, event ->
                when (event.action) {
                    MotionEvent.ACTION_DOWN -> {
                        v.scaleX = 0.985f
                        v.scaleY = 0.985f
                    }
                    MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                        v.scaleX = 1f
                        v.scaleY = 1f
                    }
                }
                false
            }
            this.setOnClickListener {
                autoDownloadEnabled = !autoDownloadEnabled
                prefs?.edit()?.apply {
                    this.putBoolean(PREF_AUTO_DOWNLOAD, autoDownloadEnabled)
                    this.apply()
                }
                updateAutoDownloadUI()
                Toast.makeText(this@FloatingBubbleService, "Auto-Download ${if (autoDownloadEnabled) "ON" else "OFF"}", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun updateAutoDownloadUI() {
        val density = resources.displayMetrics.density
        autoDownloadSwitchTrack?.background = GradientDrawable().apply {
            this.shape = GradientDrawable.RECTANGLE
            this.cornerRadius = 999f * density
            this.setColor(if (autoDownloadEnabled) Color.parseColor("#FF5722") else Color.parseColor("#2B3140"))
            this.setStroke(
                (1 * density).toInt(),
                if (autoDownloadEnabled) Color.parseColor("#55FFFFFF") else Color.parseColor("#2EFFFFFF")
            )
        }
        (autoDownloadToggleLed?.layoutParams as? FrameLayout.LayoutParams)?.let { lp ->
            lp.gravity = Gravity.CENTER_VERTICAL or (if (autoDownloadEnabled) Gravity.END else Gravity.START)
            autoDownloadToggleLed?.layoutParams = lp
        }
        autoDownloadToggleLed?.background = createCircleDrawable(if (autoDownloadEnabled) Color.WHITE else Color.parseColor("#CBD5E1"))
        autoDownloadToggleText?.text = if (autoDownloadEnabled) "ON" else "OFF"
        autoDownloadToggleText?.setTextColor(
            if (autoDownloadEnabled) Color.parseColor("#FF8A65") else Color.parseColor("#9CA3AF")
        )
        manualDownloadBtn?.visibility = if (autoDownloadEnabled) View.GONE else View.VISIBLE
    }

    private fun createMechanicalButton(
        text: String,
        density: Float,
        isAccent: Boolean = false,
        isGreen: Boolean = false,
        isCompact: Boolean = false,
        onClick: () -> Unit
    ): View {
        return TextView(this).apply {
            this.text = text
            this.setTextSize(TypedValue.COMPLEX_UNIT_SP, if (isCompact) 10.5f else 11.5f)
            this.typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            this.setTextColor(Color.WHITE)
            this.gravity = Gravity.CENTER
            this.includeFontPadding = false

            val padH = (if (isCompact) 10 * density else 13 * density).toInt()
            val padV = (if (isCompact) 6 * density else 7.5f * density).toInt()
            this.setPadding(padH, padV, padH, padV)

            val shape = when {
                isGreen -> GradientDrawable(
                    GradientDrawable.Orientation.LEFT_RIGHT,
                    intArrayOf(Color.parseColor("#10B981"), Color.parseColor("#059669"))
                ).apply {
                    this.shape = GradientDrawable.RECTANGLE
                    this.cornerRadius = 10 * density
                    this.setStroke((1 * density).toInt(), Color.parseColor("#44FFFFFF"))
                }
                isAccent -> GradientDrawable(
                    GradientDrawable.Orientation.LEFT_RIGHT,
                    intArrayOf(Color.parseColor("#FF5722"), Color.parseColor("#E64A19"))
                ).apply {
                    this.shape = GradientDrawable.RECTANGLE
                    this.cornerRadius = 10 * density
                    this.setStroke((1 * density).toInt(), Color.parseColor("#44FFFFFF"))
                }
                else -> GradientDrawable().apply {
                    this.shape = GradientDrawable.RECTANGLE
                    this.cornerRadius = 10 * density
                    this.setColor(Color.parseColor("#242936"))
                    this.setStroke((1 * density).toInt(), Color.parseColor("#26FFFFFF"))
                }
            }
            this.background = shape

            this.setOnTouchListener { v, event ->
                when (event.action) {
                    MotionEvent.ACTION_DOWN -> {
                        v.scaleX = 0.96f
                        v.scaleY = 0.96f
                    }
                    MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                        v.scaleX = 1f
                        v.scaleY = 1f
                    }
                }
                false
            }
            this.setOnClickListener { onClick() }
        }
    }

    // -------------------------------------------------------------------------
    // 3. SLIDE-OUT / DISMISS CONTROLS
    // -------------------------------------------------------------------------
    private fun openPanel() {
        if (isPanelOpen) return
        isPanelOpen = true
        resetIdleFade()

        if (tabInnerFrame?.isFinishedOrFailed() == true) {
            tabInnerFrame?.resetToIdle()
        }
        panelMachineCard?.setGlowColor(Color.parseColor("#2BFFFFFF"))

        val overlay = panelRootOverlay ?: return
        val card = panelMachineCard ?: return

        overlay.visibility = View.VISIBLE
        overlay.alpha = 1f

        val cardLp = card.layoutParams as FrameLayout.LayoutParams
        cardLp.gravity = if (isLeftEdge) (Gravity.START or Gravity.CENTER_VERTICAL) else (Gravity.END or Gravity.CENTER_VERTICAL)
        card.layoutParams = cardLp

        val screenWidth = resources.displayMetrics.widthPixels.toFloat()
        val startX = if (isLeftEdge) -screenWidth else screenWidth
        card.translationX = startX

        val anim = ValueAnimator.ofFloat(startX, 0f).apply {
            this.duration = 200L
            this.addUpdateListener { va ->
                val v = va.animatedValue as Float
                card.translationX = v
            }
        }
        anim.start()

        lastRxBytes = TrafficStats.getTotalRxBytes()
        lastTxBytes = TrafficStats.getTotalTxBytes()
        lastTrafficSampleTime = System.currentTimeMillis()
        mainHandler.post(trafficRunnable)

        applyCompactModeUI()
        serverReactorView?.startAnimations()
        speedArcGaugeView?.setSpeedMb(if (isDownloading) currentDownloadSpeedMb.toFloat() else 0f)
        refreshTodayStatsUI()
        updateSmartKeyUI()
        updateKeepAliveUI()
        updateInstrumentUI()
        updateQueueUI()
        checkClipboardOnOpen()
        refreshClipboardHintChip()
        measureNetPing()
    }

    private fun closePanel() {
        if (!isPanelOpen) return
        val card = panelMachineCard ?: return
        val overlay = panelRootOverlay ?: return

        val screenWidth = resources.displayMetrics.widthPixels.toFloat()
        val targetX = if (isLeftEdge) -screenWidth else screenWidth

        val anim = ValueAnimator.ofFloat(0f, targetX).apply {
            this.duration = 200L
            this.addUpdateListener { va ->
                val v = va.animatedValue as Float
                card.translationX = v
            }
            this.addListener(object : AnimatorListenerAdapter() {
                override fun onAnimationEnd(animation: Animator) {
                    overlay.visibility = View.GONE
                    isPanelOpen = false
                    serverReactorView?.stopAnimations()
                    resetIdleFade()
                }
            })
        }
        anim.start()
    }

    private fun checkClipboardOnOpen() {
        try {
            if (!autoDownloadEnabled || isDownloading) return
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clip: ClipData? = cm.primaryClip
            if (clip != null && clip.itemCount > 0) {
                val clipText = clip.getItemAt(0)?.coerceToText(this)?.toString()
                val supported = extractSupportedUrl(clipText)
                if (supported != null) {
                    val lastDl = recentDownloads[supported] ?: 0L
                    if (System.currentTimeMillis() - lastDl > 120_000L) {
                        linkEditText?.setText(supported)
                        updateSmartKeyUI()
                        enqueueOrStartDownload(supported, isManual = false)
                    }
                }
            }
        } catch (_: Exception) {}
    }

    private fun handlePasteButtonClick() {
        try {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clip: ClipData? = cm.primaryClip
            if (clip != null && clip.itemCount > 0) {
                val clipText = clip.getItemAt(0)?.coerceToText(this)?.toString()?.trim() ?: ""
                if (clipText.isNotBlank()) {
                    linkEditText?.setText(clipText)
                    updateSmartKeyUI()
                    refreshClipboardHintChip()
                    val supported = extractSupportedUrl(clipText)
                    if (supported != null) {
                        if (autoDownloadEnabled) {
                            enqueueOrStartDownload(supported, isManual = false)
                        }
                    } else {
                        Toast.makeText(this, "Clipboard URL not in supported platforms", Toast.LENGTH_SHORT).show()
                    }
                } else {
                    Toast.makeText(this, "Clipboard is empty", Toast.LENGTH_SHORT).show()
                }
            } else {
                Toast.makeText(this, "Clipboard is empty", Toast.LENGTH_SHORT).show()
            }
        } catch (e: Exception) {
            Toast.makeText(this, "Paste failed: ${e.message}", Toast.LENGTH_SHORT).show()
        }
    }

    // -------------------------------------------------------------------------
    // 4. QUEUE & AUTO-DOWNLOAD PIPELINE
    // -------------------------------------------------------------------------
    private fun enqueueOrStartDownload(url: String, isManual: Boolean, force: Boolean = false) {
        val supportedUrl = extractSupportedUrl(url)
        if (supportedUrl == null) {
            if (isManual) {
                Toast.makeText(this, "Supported: TikTok, YouTube, Instagram, Facebook", Toast.LENGTH_SHORT).show()
            }
            return
        }

        val normUrl = VideoDownloaderPlugin.normalizeUrl(supportedUrl)

        if (isDownloading) {
            if (!downloadQueue.contains(normUrl) && normUrl != activeNormalizedUrl) {
                downloadQueue.addLast(normUrl)
                updateQueueUI()
                Toast.makeText(this, "Queued (${downloadQueue.size} in queue)", Toast.LENGTH_SHORT).show()
            } else {
                if (isManual) {
                    Toast.makeText(this, "Already downloading or in queue", Toast.LENGTH_SHORT).show()
                }
            }
            return
        }

        // Duplicate check before downloading
        if (!force) {
            val dup = VideoDownloaderPlugin.checkDuplicateDownload(this, normUrl)
            if (dup != null) {
                showAlreadyDownloadedUI(dup, normUrl)
                return
            }
        }

        val lastTime = recentDownloads[normUrl] ?: 0L
        if (!isManual && !force && (System.currentTimeMillis() - lastTime < 120_000L)) {
            return
        }

        startBackgroundDownload(normUrl, force)
    }

    private fun updateQueueUI() {
        tabInnerFrame?.setQueueCount(downloadQueue.size)
        queueStatusText?.text = "${downloadQueue.size}"
        queueStatusText?.setTextColor(
            if (downloadQueue.isNotEmpty()) Color.parseColor("#FF8A65") else Color.parseColor("#9CA3AF")
        )
    }

    private fun processNextInQueue() {
        if (!isDownloading && downloadQueue.isNotEmpty()) {
            val nextUrl = downloadQueue.removeFirst()
            updateQueueUI()
            startBackgroundDownload(nextUrl, force = false)
        }
    }

    private fun showAlreadyDownloadedUI(dup: JSONObject, normUrl: String) {
        val density = resources.displayMetrics.density
        val title = dup.optString("title", "Media")
        val fileUri = dup.optString("fileUri", "")
        val isPhoto = dup.optString("type") == "photo"

        progressContainer?.visibility = View.VISIBLE
        progressStatusText?.text = if (isPhoto) "Already downloaded: $title (${dup.optInt("imageCount", 0)} photos)" else "Already downloaded: $title"
        progressSpeedText?.text = "SAVED"
        progressSpeedText?.setTextColor(Color.parseColor("#34D399"))
        segmentedProgressBar?.setProgress(100)
        segmentedProgressBar?.setProgressColor(Color.parseColor("#10B981"))

        val row = finishedActionsLayout ?: return
        row.removeAllViews()
        row.visibility = View.VISIBLE

        val actionBtn = createMechanicalButton(
            text = if (isPhoto) "Open" else "Play",
            density = density,
            isAccent = true,
            isCompact = true,
            onClick = {
                if (isPhoto) {
                    openPicturesFolder(fileUri)
                } else if (fileUri.isNotBlank()) {
                    try {
                        val intent = Intent(this@FloatingBubbleService, VideoPlayerActivity::class.java).apply {
                            this.action = Intent.ACTION_VIEW
                            this.setData(Uri.parse(fileUri))
                            this.putExtra("video_title", title)
                            this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        }
                        startActivity(intent)
                    } catch (_: Exception) {
                        openGalleryFolder()
                    }
                } else {
                    openGalleryFolder()
                }
            }
        )

        val dlAgainBtn = createMechanicalButton(
            text = "Again",
            density = density,
            isCompact = true,
            onClick = {
                startBackgroundDownload(normUrl, force = true)
            }
        ).apply {
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.leftMargin = (6 * density).toInt()
            }
        }

        val closeBtn = createMechanicalButton(
            text = "Dismiss",
            density = density,
            isCompact = true,
            onClick = {
                progressContainer?.visibility = View.GONE
                row.visibility = View.GONE
            }
        ).apply {
            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                this.leftMargin = (6 * density).toInt()
            }
        }

        row.addView(actionBtn)
        row.addView(dlAgainBtn)
        row.addView(closeBtn)
    }

    private fun openPicturesFolder(firstUri: String? = null) {
        if (!firstUri.isNullOrBlank()) {
            try {
                val intent = Intent(Intent.ACTION_VIEW).apply {
                    this.setDataAndType(Uri.parse(firstUri), "image/*")
                    this.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(intent)
                return
            } catch (_: Exception) {}
        }
        try {
            val intent = Intent(Intent.ACTION_VIEW).apply {
                this.setDataAndType(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, "image/*")
                this.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(intent)
        } catch (_: Exception) {
            openGalleryFolder()
        }
    }

    private fun startBackgroundDownload(videoUrl: String, force: Boolean = false) {
        val initialCandidates = VideoDownloaderPlugin.buildCandidateServers(this@FloatingBubbleService)
        if (initialCandidates.isEmpty()) {
            Toast.makeText(this, "Set Render Backend URL in OmniDrop Settings", Toast.LENGTH_LONG).show()
            progressContainer?.visibility = View.VISIBLE
            progressStatusText?.text = "Server URL missing in Settings."
            segmentedProgressBar?.setProgress(0)
            return
        }

        val normalizedUrl = VideoDownloaderPlugin.normalizeUrl(videoUrl)
        if (VideoDownloaderPlugin.inFlightDownloads.putIfAbsent(normalizedUrl, true) != null) {
            Toast.makeText(this, "Download already in progress...", Toast.LENGTH_SHORT).show()
            return
        }

        isDownloading = true
        isDownloadCancelled = false
        isWaitingForBytes = true
        downloadWaitStartedAt = System.currentTimeMillis()
        wakeRetryStatusText = null
        activeNormalizedUrl = normalizedUrl
        activeTargetUri = null
        activeTargetPartFile = null
        activeDownloadConnection = null
        activeDownloadOutputStream = null
        lastFailedUrl = null

        val notifId = NotificationHelper.nextNotificationId()
        activeDownloadNotifId = notifId
        val control = VideoDownloaderPlugin.Companion.ActiveDownloadControl(
            normalizedUrl = normalizedUrl,
            notifId = notifId,
            onCancelUiCallback = {
                mainHandler.post { cancelCurrentDownload() }
            }
        )
        activeDownloadControl = control
        VideoDownloaderPlugin.activeDownloadControls[normalizedUrl] = control

        NotificationHelper.showDownloadProgressNotification(
            context = this@FloatingBubbleService,
            notifId = notifId,
            downloadUrl = normalizedUrl,
            title = "OmniDrop Download",
            percent = 0,
            speedMb = 0.0,
            isIndeterminate = true,
            statusOverride = "Connecting..."
        )

        mainHandler.post {
            resetIdleFade()
            updateSmartKeyUI()
            retryBtn?.visibility = View.GONE
            tabInnerFrame?.setDownloading(0)
            panelMachineCard?.setGlowColor(Color.parseColor("#FF5722"))
            segmentedProgressBar?.setProgressColor(Color.parseColor("#FF5722"))
            progressContainer?.visibility = View.VISIBLE
            finishedActionsLayout?.visibility = View.GONE
            segmentedProgressBar?.setProgress(0)
            progressStatusText?.text = "Connecting... 1s"
            progressSpeedText?.text = ""
            progressSpeedText?.setTextColor(Color.parseColor("#FF8A65"))
            mainHandler.removeCallbacks(downloadWaitTimerRunnable)
            mainHandler.postDelayed(downloadWaitTimerRunnable, 1000L)
        }

        backgroundExecutor.execute {
            var targetUri: Uri? = null
            var privatePartFile: File? = null
            var conn: HttpURLConnection? = null
            var input: InputStream? = null
            var output: OutputStream? = null
            var title = "Video"
            var streamSucceeded = false
            val operationStartMs = System.currentTimeMillis()
            val maxOperationMs = 300_000L
            var effectiveQuality = VideoDownloaderPlugin.resolveEffectiveQuality(this@FloatingBubbleService, defaultQuality)

            try {
                if (isDownloadCancelled || control.cancelled.get()) throw InterruptedException("Cancelled")

                val candidates = VideoDownloaderPlugin.buildCandidateServers(this@FloatingBubbleService)
                if (candidates.isEmpty()) {
                    throw java.io.IOException("Server URL missing in Settings.")
                }

                val fallbackToBest = prefs?.getBoolean("fallback_to_best", true) ?: true
                var activeResp: HttpResponseData? = null
                var winningServer: VideoDownloaderPlugin.Companion.ServerEndpoint = candidates[0]
                var thumbnail = ""
                var uploader = "Creator"
                var cleanPlatform = VideoDownloaderPlugin.detectPlatformName(normalizedUrl)
                val sdf = java.text.SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US)
                var dateStr = sdf.format(java.util.Date())
                effectiveQuality = VideoDownloaderPlugin.resolveEffectiveQuality(this@FloatingBubbleService, defaultQuality)

                for (serverIdx in candidates.indices) {
                    if (isDownloadCancelled) throw InterruptedException("Cancelled")
                    val server = candidates[serverIdx]
                    val hasNextCandidate = serverIdx < candidates.size - 1
                    val roleTag = if (server.role == "backup") "[BACKUP] " else ""
                    val currentBaseUrl = server.baseUrl
                    val currentApiKey = server.apiKey

                    if (serverIdx > 0) {
                        val switchLabel = "${roleTag}Connecting..."
                        wakeRetryStatusText = switchLabel
                        mainHandler.post {
                            progressStatusText?.text = switchLabel
                        }
                    }

                    // Step 1: Optional POST /info with 25s timeout (failure never blocks download)
                    var platform = ""
                    val availableQualities = HashSet<String>()
                    var infoAbortToNextServer = false

                    try {
                        val infoEndpoint = "$currentBaseUrl/info"
                        val infoHeaders = HashMap<String, String>().apply {
                            this["Content-Type"] = "application/json; charset=UTF-8"
                            if (currentApiKey.isNotBlank()) this["x-api-key"] = currentApiKey
                        }
                        val iPayload = JSONObject().apply { this.put("url", normalizedUrl) }
                        val infoResp = VideoDownloaderPlugin.httpRequest(
                            context = this@FloatingBubbleService,
                            method = "POST",
                            url = infoEndpoint,
                            headers = infoHeaders,
                            body = iPayload.toString(),
                            connectTimeoutMs = 25000,
                            readTimeoutMs = 25000,
                            streamBody = false,
                            connectionRefCallback = { activeDownloadConnection = it }
                        )
                        activeDownloadConnection = null
                        if (infoResp.statusCode in 200..299) {
                            val respText = infoResp.bodyText()
                            if (respText.isNotBlank()) {
                                val json = JSONObject(respText)
                                val jsonTitle = json.optString("title", "")
                                if (jsonTitle.isNotBlank()) {
                                    title = jsonTitle
                                }
                                thumbnail = json.optString("thumbnail", "")
                                uploader = json.optString("uploader", "Creator")
                                platform = json.optString("platform", "")
                                val qArr = json.optJSONArray("qualities")
                                if (qArr != null) {
                                    for (qi in 0 until qArr.length()) {
                                        val qItem = qArr.optString(qi, "").lowercase()
                                        if (qItem.isNotBlank()) availableQualities.add(qItem)
                                    }
                                }
                            }
                        } else if ((infoResp.isConnectionError || infoResp.isConnectTimeout) && hasNextCandidate) {
                            infoAbortToNextServer = true
                        }
                    } catch (_: Throwable) {}

                    if (infoAbortToNextServer && hasNextCandidate) {
                        val nextLabel = if (candidates[serverIdx + 1].role == "backup") "backup" else "primary"
                        val switchMsg = "Switching to $nextLabel server..."
                        wakeRetryStatusText = switchMsg
                        mainHandler.post {
                            progressStatusText?.text = switchMsg
                        }
                        continue
                    }

                    if (isDownloadCancelled) throw InterruptedException("Cancelled")

                    cleanPlatform = VideoDownloaderPlugin.cleanPlatformName(platform, normalizedUrl)
                    dateStr = sdf.format(java.util.Date())

                    if (title.isBlank() || title.equals("video", ignoreCase = true) || title.startsWith("OmniDrop", ignoreCase = true)) {
                        title = "$cleanPlatform video - $dateStr"
                    }

                    effectiveQuality = VideoDownloaderPlugin.resolveEffectiveQuality(this@FloatingBubbleService, defaultQuality)
                    if (fallbackToBest && availableQualities.isNotEmpty() && !effectiveQuality.equals("best", ignoreCase = true) && !effectiveQuality.equals("audio", ignoreCase = true)) {
                        if (!availableQualities.contains(effectiveQuality.lowercase())) {
                            effectiveQuality = "best"
                        }
                    }

                    // Step 2: Direct POST /download with wake-up retry & backup failover
                    val downloadEndpoint = "$currentBaseUrl/download"
                    val dlHeaders = HashMap<String, String>().apply {
                        this["Content-Type"] = "application/json; charset=UTF-8"
                        this["Accept"] = "*/*"
                        if (currentApiKey.isNotBlank()) this["x-api-key"] = currentApiKey
                    }

                    var shouldFailover = false
                    val maxAttempts = 6
                    for (attempt in 1..maxAttempts) {
                        if (isDownloadCancelled) throw InterruptedException("Cancelled")
                        val elapsedTotal = System.currentTimeMillis() - operationStartMs
                        if (elapsedTotal >= maxOperationMs) {
                            throw java.io.IOException("Timed out after 5m limit")
                        }

                        if (attempt > 1) {
                            val wakeMsg = "${roleTag}Waking server... attempt $attempt/$maxAttempts"
                            wakeRetryStatusText = wakeMsg
                            mainHandler.post {
                                progressStatusText?.text = wakeMsg
                            }
                            NotificationHelper.showDownloadProgressNotification(
                                context = this@FloatingBubbleService,
                                notifId = notifId,
                                downloadUrl = normalizedUrl,
                                title = title,
                                percent = 0,
                                speedMb = 0.0,
                                isIndeterminate = true,
                                statusOverride = wakeMsg
                            )
                        } else if (serverIdx > 0) {
                            wakeRetryStatusText = "${roleTag}Connecting..."
                            mainHandler.post {
                                progressStatusText?.text = "${roleTag}Connecting..."
                            }
                            NotificationHelper.showDownloadProgressNotification(
                                context = this@FloatingBubbleService,
                                notifId = notifId,
                                downloadUrl = normalizedUrl,
                                title = title,
                                percent = 0,
                                speedMb = 0.0,
                                isIndeterminate = true,
                                statusOverride = "${roleTag}Connecting..."
                            )
                        } else {
                            NotificationHelper.showDownloadProgressNotification(
                                context = this@FloatingBubbleService,
                                notifId = notifId,
                                downloadUrl = normalizedUrl,
                                title = title,
                                percent = 0,
                                speedMb = 0.0,
                                isIndeterminate = true,
                                statusOverride = "Connecting..."
                            )
                        }

                        val payload = JSONObject().apply {
                            this.put("url", normalizedUrl)
                            this.put("quality", effectiveQuality)
                        }
                        var resp = VideoDownloaderPlugin.httpRequest(
                            context = this@FloatingBubbleService,
                            method = "POST",
                            url = downloadEndpoint,
                            headers = dlHeaders,
                            body = payload.toString(),
                            connectTimeoutMs = 30000,
                            readTimeoutMs = 180000,
                            streamBody = true,
                            connectionRefCallback = {
                                conn = it
                                activeDownloadConnection = it
                                control.connection = it
                            }
                        )

                        if (isDownloadCancelled) throw InterruptedException("Cancelled")

                        if (resp.statusCode !in 200..299 &&
                            resp.statusCode !in listOf(0, 502, 503, 504) &&
                            fallbackToBest &&
                            !effectiveQuality.equals("best", ignoreCase = true) &&
                            !effectiveQuality.equals("audio", ignoreCase = true)
                        ) {
                            effectiveQuality = "best"
                            val fallbackPayload = JSONObject().apply {
                                this.put("url", normalizedUrl)
                                this.put("quality", effectiveQuality)
                            }
                            resp = VideoDownloaderPlugin.httpRequest(
                                context = this@FloatingBubbleService,
                                method = "POST",
                                url = downloadEndpoint,
                                headers = dlHeaders,
                                body = fallbackPayload.toString(),
                                connectTimeoutMs = 30000,
                                readTimeoutMs = 180000,
                                streamBody = true,
                                connectionRefCallback = {
                                    conn = it
                                    activeDownloadConnection = it
                                }
                            )
                            if (isDownloadCancelled) throw InterruptedException("Cancelled")
                        }

                        if (resp.statusCode in 200..299 && resp.inputStream != null) {
                            activeResp = resp
                            winningServer = server
                            break
                        }

                        // Fail fast if phone has no internet connection
                        if (resp.isNoInternet) {
                            isWaitingForBytes = false
                            mainHandler.removeCallbacks(downloadWaitTimerRunnable)
                            val offlineReason = "No internet"
                            lastFailedUrl = normalizedUrl
                            currentDownloadSpeedMb = 0.0
                            VideoDownloaderPlugin.recordFailedLink(this@FloatingBubbleService, normalizedUrl, cleanPlatform, title, offlineReason)
                            VideoDownloaderPlugin.recordFailedStat(this@FloatingBubbleService)
                            val notifyFail = prefs?.getBoolean("notify_download_fail", true) ?: true
                            if (notifyFail) {
                                NotificationHelper.showDownloadFailedNotification(
                                    context = this@FloatingBubbleService,
                                    title = "Download Failed",
                                    message = offlineReason,
                                    failedUrl = normalizedUrl,
                                    quality = effectiveQuality
                                )
                            }
                            mainHandler.post {
                                progressStatusText?.text = offlineReason
                                progressSpeedText?.text = "Error"
                                isDownloading = false
                                speedArcGaugeView?.setSpeedMb(0f)
                                tabInnerFrame?.setFailed()
                                panelMachineCard?.setGlowColor(Color.parseColor("#EF4444"))
                                segmentedProgressBar?.setProgressColor(Color.parseColor("#EF4444"))
                                retryBtn?.visibility = View.VISIBLE
                                updateSmartKeyUI()
                                refreshClipboardHintChip()
                                performHapticFeedback(isSuccess = false)
                                mainHandler.postDelayed({ processNextInQueue() }, 1200L)
                            }
                            return@execute
                        }

                        // Immediate failover on DNS, connection error, or connect-phase timeout
                        if ((resp.isConnectionError || resp.isConnectTimeout) && hasNextCandidate) {
                            val nextLabel = if (candidates[serverIdx + 1].role == "backup") "backup" else "primary"
                            val switchMsg = "Switching to $nextLabel server..."
                            wakeRetryStatusText = switchMsg
                            mainHandler.post {
                                progressStatusText?.text = switchMsg
                            }
                            NotificationHelper.showDownloadProgressNotification(
                                context = this@FloatingBubbleService,
                                notifId = notifId,
                                downloadUrl = normalizedUrl,
                                title = title,
                                percent = 0,
                                speedMb = 0.0,
                                isIndeterminate = true,
                                statusOverride = switchMsg
                            )
                            shouldFailover = true
                            break
                        }

                        val isWakeRetryable = (
                            resp.isTimeout ||
                            resp.isConnectionError ||
                            resp.statusCode == 502 ||
                            resp.statusCode == 503 ||
                            resp.statusCode == 504
                        )

                        if (!isWakeRetryable) {
                            isWaitingForBytes = false
                            mainHandler.removeCallbacks(downloadWaitTimerRunnable)
                            val immediateReason = resp.friendlyError.ifBlank { "Server returned ${resp.statusCode}" }
                            lastFailedUrl = normalizedUrl
                            currentDownloadSpeedMb = 0.0
                            VideoDownloaderPlugin.recordFailedLink(this@FloatingBubbleService, normalizedUrl, cleanPlatform, title, immediateReason)
                            VideoDownloaderPlugin.recordFailedStat(this@FloatingBubbleService)
                            val notifyFail = prefs?.getBoolean("notify_download_fail", true) ?: true
                            if (notifyFail) {
                                NotificationHelper.showDownloadFailedNotification(
                                    context = this@FloatingBubbleService,
                                    title = "Download Failed",
                                    message = immediateReason,
                                    failedUrl = normalizedUrl,
                                    quality = effectiveQuality
                                )
                            }
                            mainHandler.post {
                                progressStatusText?.text = immediateReason
                                progressSpeedText?.text = "Error"
                                isDownloading = false
                                speedArcGaugeView?.setSpeedMb(0f)
                                tabInnerFrame?.setFailed()
                                panelMachineCard?.setGlowColor(Color.parseColor("#EF4444"))
                                segmentedProgressBar?.setProgressColor(Color.parseColor("#EF4444"))
                                retryBtn?.visibility = View.VISIBLE
                                updateSmartKeyUI()
                                refreshClipboardHintChip()
                                performHapticFeedback(isSuccess = false)
                                mainHandler.postDelayed({ processNextInQueue() }, 1200L)
                            }
                            return@execute
                        }

                        if (attempt < maxAttempts) {
                            val remainingMs = maxOperationMs - (System.currentTimeMillis() - operationStartMs)
                            if (remainingMs <= 0L) {
                                if (hasNextCandidate) {
                                    shouldFailover = true
                                    break
                                }
                                throw java.io.IOException("Timed out after 5m limit (${resp.friendlyError})")
                            }
                            val nextWakeMsg = "${roleTag}Waking server... attempt ${attempt + 1}/$maxAttempts"
                            wakeRetryStatusText = nextWakeMsg
                            mainHandler.post {
                                progressStatusText?.text = nextWakeMsg
                            }
                            NotificationHelper.showDownloadProgressNotification(
                                context = this@FloatingBubbleService,
                                notifId = notifId,
                                downloadUrl = normalizedUrl,
                                title = title,
                                percent = 0,
                                speedMb = 0.0,
                                isIndeterminate = true,
                                statusOverride = nextWakeMsg
                            )
                            var slept = 0L
                            val targetSleep = minOf(5000L, remainingMs)
                            while (slept < targetSleep) {
                                if (isDownloadCancelled || control.cancelled.get()) throw InterruptedException("Cancelled")
                                val step = minOf(200L, targetSleep - slept)
                                Thread.sleep(step)
                                slept += step
                            }
                        } else if (hasNextCandidate) {
                            val nextLabel = if (candidates[serverIdx + 1].role == "backup") "backup" else "primary"
                            val switchMsg = "Switching to $nextLabel server..."
                            wakeRetryStatusText = switchMsg
                            mainHandler.post {
                                progressStatusText?.text = switchMsg
                            }
                            shouldFailover = true
                            break
                        } else {
                            isWaitingForBytes = false
                            mainHandler.removeCallbacks(downloadWaitTimerRunnable)
                            val finalReason = resp.friendlyError.ifBlank { "Server failed after $maxAttempts attempts" }
                            lastFailedUrl = normalizedUrl
                            currentDownloadSpeedMb = 0.0
                            VideoDownloaderPlugin.recordFailedLink(this@FloatingBubbleService, normalizedUrl, cleanPlatform, title, finalReason)
                            VideoDownloaderPlugin.recordFailedStat(this@FloatingBubbleService)
                            val notifyFail = prefs?.getBoolean("notify_download_fail", true) ?: true
                            if (notifyFail) {
                                NotificationHelper.showDownloadFailedNotification(
                                    context = this@FloatingBubbleService,
                                    title = "Download Failed",
                                    message = finalReason,
                                    failedUrl = normalizedUrl,
                                    quality = effectiveQuality
                                )
                            }
                            mainHandler.post {
                                progressStatusText?.text = finalReason
                                progressSpeedText?.text = "Error"
                                isDownloading = false
                                speedArcGaugeView?.setSpeedMb(0f)
                                tabInnerFrame?.setFailed()
                                panelMachineCard?.setGlowColor(Color.parseColor("#EF4444"))
                                segmentedProgressBar?.setProgressColor(Color.parseColor("#EF4444"))
                                retryBtn?.visibility = View.VISIBLE
                                updateSmartKeyUI()
                                refreshClipboardHintChip()
                                performHapticFeedback(isSuccess = false)
                                mainHandler.postDelayed({ processNextInQueue() }, 1200L)
                            }
                            return@execute
                        }
                    }

                    if (activeResp != null) {
                        break
                    }
                    if (!shouldFailover) {
                        break
                    }
                }

                val readyResp = activeResp ?: throw java.io.IOException("No response stream from server")
                VideoDownloaderPlugin.setStickyActiveRole(this@FloatingBubbleService, winningServer.role)
                conn = readyResp.connection
                val respStream = readyResp.inputStream ?: throw java.io.IOException("Empty response stream from server")

                val contentType = readyResp.contentType.orEmpty()
                if (contentType.contains("application/zip", ignoreCase = true)) {
                    isWaitingForBytes = false
                    mainHandler.removeCallbacks(downloadWaitTimerRunnable)
                    mainHandler.post {
                        progressStatusText?.text = "Downloading..."
                        segmentedProgressBar?.setProgress(30)
                        tabInnerFrame?.setDownloading(30)
                    }

                    val zis = ZipInputStream(respStream)
                    val resolver = contentResolver
                    val savedUris = ArrayList<Uri>()
                    var zipEntry = zis.nextEntry
                    var photoIndex = 0

                    while (zipEntry != null) {
                        if (isDownloadCancelled) throw InterruptedException("Cancelled")
                        val entryName = zipEntry.name
                        if (!zipEntry.isDirectory && (entryName.endsWith(".jpg", ignoreCase = true) || entryName.endsWith(".jpeg", ignoreCase = true) || entryName.endsWith(".png", ignoreCase = true) || entryName.endsWith(".webp", ignoreCase = true))) {
                            photoIndex++
                            val paddedNum = String.format(Locale.US, "%02d", photoIndex)
                            val cleanTitle = title
                                .replace("[\\\\/:*?\"<>|\\r\\n]".toRegex(), "_")
                                .replace("\\s+".toRegex(), " ")
                                .trim()
                                .take(60)
                                .ifBlank { "TikTok_photo" }
                            val photoDisplayName = "${cleanTitle}_$paddedNum.jpg"

                            val imgValues = ContentValues().apply {
                                this.put(MediaStore.MediaColumns.DISPLAY_NAME, photoDisplayName)
                                this.put(MediaStore.MediaColumns.MIME_TYPE, "image/jpeg")
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                                    this.put(MediaStore.MediaColumns.RELATIVE_PATH, "Pictures/OmniDrop")
                                    this.put(MediaStore.MediaColumns.IS_PENDING, 1)
                                }
                            }

                            val collectionUri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                                MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                            } else {
                                MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                            }

                            val itemUri = resolver.insert(collectionUri, imgValues)
                            if (itemUri != null) {
                                resolver.openOutputStream(itemUri)?.use { outStream ->
                                    val buf = ByteArray(8192)
                                    var len: Int
                                    while (zis.read(buf).also { len = it } != -1) {
                                        if (isDownloadCancelled) throw InterruptedException("Cancelled")
                                        outStream.write(buf, 0, len)
                                    }
                                    outStream.flush()
                                }
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                                    val updateValues = ContentValues().apply {
                                        this.put(MediaStore.MediaColumns.IS_PENDING, 0)
                                    }
                                    resolver.update(itemUri, updateValues, null, null)
                                }
                                savedUris.add(itemUri)
                                val currentCount = photoIndex
                                mainHandler.post {
                                    val pct = (30 + (currentCount * 5)).coerceAtMost(95)
                                    segmentedProgressBar?.setProgress(pct)
                                    tabInnerFrame?.setDownloading(pct)
                                    progressStatusText?.text = "Saving photo $currentCount to Pictures/OmniDrop..."
                                    progressSpeedText?.text = "SAVING"
                                }
                                NotificationHelper.showDownloadProgressNotification(
                                    context = this@FloatingBubbleService,
                                    notifId = notifId,
                                    downloadUrl = normalizedUrl,
                                    title = title,
                                    percent = (30 + (currentCount * 5)).coerceAtMost(95),
                                    speedMb = 0.0,
                                    isIndeterminate = true,
                                    statusOverride = "Saving photo $currentCount..."
                                )
                            }
                        }
                        zis.closeEntry()
                        zipEntry = zis.nextEntry
                    }
                    zis.close()
                    streamSucceeded = true

                    val totalPhotos = savedUris.size
                    val firstUri = savedUris.firstOrNull()?.toString() ?: ""
                    val archiveFileName = "$title [TikTok photos]"
                    val photoUriStrings = savedUris.map { it.toString() }
                    val savedTimestamp = System.currentTimeMillis()
                    recentDownloads[normalizedUrl] = savedTimestamp
                    lastFinishedFileUri = firstUri

                    val localPhotoThumb = if (firstUri.isNotBlank()) VideoDownloaderPlugin.extractPhotoThumbnailBase64(this@FloatingBubbleService, firstUri) else ""
                    val safeRemoteThumb = VideoDownloaderPlugin.sanitizeRemoteThumbnailUrl(thumbnail)
                    val effectiveThumb = if (VideoDownloaderPlugin.isValidDataImageUri(localPhotoThumb)) localPhotoThumb else safeRemoteThumb

                    val metaObj = JSONObject().apply {
                        this.put("type", "photo")
                        this.put("title", title)
                        this.put("platform", "TikTok")
                        this.put("uploader", uploader)
                        this.put("thumbnail", effectiveThumb)
                        this.put("thumbnailUrl", safeRemoteThumb)
                        this.put("sourceUrl", normalizedUrl)
                        this.put("imageCount", totalPhotos)
                        this.put("downloadTime", savedTimestamp)
                        this.put("fileName", archiveFileName)
                        this.put("fileUri", firstUri)
                    }
                    VideoDownloaderPlugin.saveVideoMetadata(this@FloatingBubbleService, archiveFileName, metaObj)

                    val historyEntry = JSONObject().apply {
                        this.put("id", "dl_$savedTimestamp")
                        this.put("type", "photo")
                        this.put("url", normalizedUrl)
                        this.put("title", title)
                        this.put("thumbnail", effectiveThumb)
                        this.put("uploader", uploader)
                        this.put("platform", "TikTok")
                        this.put("quality", "photo")
                        this.put("imageCount", totalPhotos)
                        this.put("savedAt", savedTimestamp)
                        this.put("fileName", archiveFileName)
                        this.put("fileUri", firstUri)
                    }
                    VideoDownloaderPlugin.saveHistoryEntry(this@FloatingBubbleService, historyEntry)
                    VideoDownloaderPlugin.instance?.emitNativeDownloadFinished(historyEntry)
                    VideoDownloaderPlugin.instance?.emitLibraryChanged()
                    VideoDownloaderPlugin.removeFailedLinkByUrl(this@FloatingBubbleService, normalizedUrl)
                    VideoDownloaderPlugin.recordDownloadStat(this@FloatingBubbleService, "TikTok", "photo", (totalPhotos.toLong() * 800L * 1024L))

                    NotificationHelper.cancelNotification(this@FloatingBubbleService, notifId)
                    val notifyFinish = prefs?.getBoolean("notify_download_finish", true) ?: true
                    if (notifyFinish) {
                        NotificationHelper.showDownloadFinishedNotification(
                            context = this@FloatingBubbleService,
                            title = title,
                            message = if (totalPhotos == 1) "Saved 1 photo" else "Saved $totalPhotos photos",
                            filePath = firstUri,
                            isImage = true,
                            thumbnailUrl = safeRemoteThumb,
                            photoUris = photoUriStrings
                        )
                    }

                    mainHandler.post {
                        tabInnerFrame?.setFinished()
                        panelMachineCard?.setGlowColor(Color.parseColor("#10B981"))
                        segmentedProgressBar?.setProgressColor(Color.parseColor("#10B981"))
                        isDownloading = false
                        currentDownloadSpeedMb = 0.0
                        speedArcGaugeView?.setSpeedMb(0f)
                        segmentedProgressBar?.setProgress(100)
                        progressStatusText?.text = "Saved $totalPhotos photos"
                        progressSpeedText?.text = "READY"
                        progressSpeedText?.setTextColor(Color.parseColor("#34D399"))
                        updateSmartKeyUI()
                        performHapticFeedback(isSuccess = true)

                        val row = finishedActionsLayout
                        if (row != null) {
                            val d = resources.displayMetrics.density
                            row.removeAllViews()
                            row.visibility = View.VISIBLE
                            val openBtn = createMechanicalButton(
                                text = "Open",
                                density = d,
                                isAccent = true,
                                isCompact = true,
                                onClick = { openPicturesFolder(firstUri) }
                            )
                            val dismissBtn = createMechanicalButton(
                                text = "Dismiss",
                                density = d,
                                isCompact = true,
                                onClick = {
                                    progressContainer?.visibility = View.GONE
                                    row.visibility = View.GONE
                                }
                            ).apply {
                                this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                                    this.leftMargin = (6 * d).toInt()
                                }
                            }
                            row.addView(openBtn)
                            row.addView(dismissBtn)
                        }

                        refreshTodayStatsUI()
                        refreshClipboardHintChip()
                        scheduleAutoClear()
                        mainHandler.postDelayed({ processNextInQueue() }, 800L)
                    }
                    return@execute
                }

                val isAudio = effectiveQuality.equals("audio", ignoreCase = true)
                val ext = if (isAudio) ".mp3" else ".mp4"
                val mediaType = if (isAudio) "audio/mpeg" else "video/mp4"
                val cleanTitle = title
                    .replace("[\\\\/:*?\"<>|\\r\\n]".toRegex(), "_")
                    .replace("\\s+".toRegex(), " ")
                    .trim()
                    .take(80)
                    .ifBlank { "$cleanPlatform video - $dateStr" }
                val fileName = VideoDownloaderPlugin.buildStyledFileName(this@FloatingBubbleService, cleanTitle, cleanPlatform, ext)

                val resolver = contentResolver
                var finalDestFile: File? = null
                var savedDisplayName = fileName

                if (isAudio) {
                    val contentValues = ContentValues().apply {
                        this.put(MediaStore.MediaColumns.DISPLAY_NAME, fileName)
                        this.put(MediaStore.MediaColumns.MIME_TYPE, mediaType)
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            this.put(MediaStore.MediaColumns.RELATIVE_PATH, "Music/OmniDrop")
                            this.put(MediaStore.MediaColumns.IS_PENDING, 1)
                        }
                    }

                    val collectionUri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                    } else {
                        MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
                    }

                    targetUri = resolver.insert(collectionUri, contentValues)
                    if (targetUri == null) {
                        mainHandler.post {
                            progressStatusText?.text = "Failed to allocate music storage."
                            progressSpeedText?.text = "Error"
                            isDownloading = false
                            tabInnerFrame?.setFailed()
                            panelMachineCard?.setGlowColor(Color.parseColor("#EF4444"))
                            segmentedProgressBar?.setProgressColor(Color.parseColor("#EF4444"))
                            updateSmartKeyUI()
                            performHapticFeedback(isSuccess = false)
                        }
                        return@execute
                    }
                    activeTargetUri = targetUri
                    control.targetUri = targetUri

                    output = resolver.openOutputStream(targetUri)
                    activeDownloadOutputStream = output
                    control.outputStream = output
                } else {
                    val videosDir = VideoDownloaderPlugin.getPrivateVideosDir(this@FloatingBubbleService)
                    val dest = VideoDownloaderPlugin.createUniquePrivateVideoFile(this@FloatingBubbleService, fileName)
                    finalDestFile = dest
                    savedDisplayName = dest.name
                    val part = File(videosDir, ".part_${System.currentTimeMillis()}_${dest.name}")
                    privatePartFile = part
                    activeTargetPartFile = part
                    control.targetFile = part
                    output = java.io.FileOutputStream(part)
                    activeDownloadOutputStream = output
                    control.outputStream = output
                }
                input = respStream
                val totalBytes = readyResp.contentLength

                var bytesCopied: Long = 0
                val buffer = ByteArray(8192)
                var bytesRead: Int
                var lastProgressUpdate = System.currentTimeMillis()
                var lastNotifUpdateTime = 0L
                var bytesSinceLastSample: Long = 0

                while (respStream.read(buffer).also { bytesRead = it } != -1) {
                    if (isDownloadCancelled || control.cancelled.get()) throw InterruptedException("Cancelled")
                    if (isWaitingForBytes) {
                        isWaitingForBytes = false
                        mainHandler.removeCallbacks(downloadWaitTimerRunnable)
                        mainHandler.post {
                            progressStatusText?.text = "Downloading..."
                        }
                    }
                    output?.write(buffer, 0, bytesRead)
                    bytesCopied += bytesRead
                    bytesSinceLastSample += bytesRead

                    val now = System.currentTimeMillis()
                    val diff = now - lastProgressUpdate
                    if (diff >= 300) {
                        val speedMbPerSec = (bytesSinceLastSample.toDouble() / (1024 * 1024)) / (diff / 1000.0)
                        val totalMb = String.format(Locale.US, "%.1f", bytesCopied / (1024.0 * 1024.0))
                        val pct = if (totalBytes > 0) ((bytesCopied * 100) / totalBytes).toInt().coerceIn(1, 99) else 50

                        lastProgressUpdate = now
                        bytesSinceLastSample = 0
                        currentDownloadSpeedMb = speedMbPerSec

                        mainHandler.post {
                            segmentedProgressBar?.setProgress(pct)
                            tabInnerFrame?.setDownloading(pct)
                            speedArcGaugeView?.setSpeedMb(speedMbPerSec.toFloat())
                            progressStatusText?.text = "Downloading · $totalMb MB"
                            progressSpeedText?.text = String.format(Locale.US, "%d%% · %.1f MB/s", pct, speedMbPerSec)
                            progressSpeedText?.setTextColor(Color.parseColor("#FF8A65"))
                        }
                        if (now - lastNotifUpdateTime >= 500L) {
                            lastNotifUpdateTime = now
                            NotificationHelper.showDownloadProgressNotification(
                                context = this@FloatingBubbleService,
                                notifId = notifId,
                                downloadUrl = normalizedUrl,
                                title = title,
                                percent = pct,
                                speedMb = speedMbPerSec,
                                isIndeterminate = (totalBytes <= 0L)
                            )
                        }
                    }
                }
                if (isDownloadCancelled || control.cancelled.get()) throw InterruptedException("Cancelled")
                output?.flush()
                output?.close()
                output = null
                activeDownloadOutputStream = null
                control.outputStream = null

                if (isAudio) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && targetUri != null) {
                        val updateValues = ContentValues().apply {
                            this.put(MediaStore.MediaColumns.IS_PENDING, 0)
                        }
                        resolver.update(targetUri, updateValues, null, null)
                    }
                } else {
                    val dest = finalDestFile ?: throw java.io.IOException("Missing private video destination")
                    val part = privatePartFile ?: throw java.io.IOException("Missing partial video file")
                    if (!part.renameTo(dest)) {
                        part.copyTo(dest, overwrite = true)
                        part.delete()
                    }
                    if (!dest.exists() || dest.length() <= 0L) {
                        throw java.io.IOException("Failed to finalize private video file")
                    }
                    privatePartFile = null
                    activeTargetPartFile = null
                    control.targetFile = null
                    targetUri = Uri.fromFile(dest)
                    activeTargetUri = targetUri
                    control.targetUri = targetUri
                }

                streamSucceeded = true
                val finalUriStr = targetUri?.toString() ?: ""

                val savedFolder = if (isAudio) "Music/OmniDrop" else "OmniDrop"
                val savedTimestamp = System.currentTimeMillis()
                recentDownloads[normalizedUrl] = savedTimestamp
                lastFinishedFileUri = finalUriStr

                val safeRemoteThumb = VideoDownloaderPlugin.sanitizeRemoteThumbnailUrl(thumbnail)
                val localVideoThumb = if (!isAudio && finalDestFile != null) {
                    VideoDownloaderPlugin.extractPrivateVideoInfo(this@FloatingBubbleService, finalDestFile!!).second
                } else {
                    ""
                }
                val effectiveThumb = if (VideoDownloaderPlugin.isValidDataImageUri(localVideoThumb)) localVideoThumb else safeRemoteThumb

                val metaObj = JSONObject().apply {
                    this.put("title", title)
                    this.put("platform", cleanPlatform)
                    this.put("uploader", uploader)
                    this.put("thumbnail", effectiveThumb)
                    this.put("thumbnailUrl", safeRemoteThumb)
                    this.put("sourceUrl", normalizedUrl)
                    this.put("downloadTime", savedTimestamp)
                    this.put("fileName", savedDisplayName)
                    this.put("fileUri", finalUriStr)
                }
                VideoDownloaderPlugin.saveVideoMetadata(this, savedDisplayName, metaObj)

                val historyEntry = JSONObject().apply {
                    this.put("id", "dl_$savedTimestamp")
                    this.put("url", normalizedUrl)
                    this.put("title", title)
                    this.put("thumbnail", effectiveThumb)
                    this.put("uploader", uploader)
                    this.put("platform", cleanPlatform)
                    this.put("quality", effectiveQuality)
                    this.put("savedAt", savedTimestamp)
                    this.put("fileName", savedDisplayName)
                    this.put("fileUri", finalUriStr)
                }
                VideoDownloaderPlugin.saveHistoryEntry(this, historyEntry)
                VideoDownloaderPlugin.instance?.emitNativeDownloadFinished(historyEntry)
                VideoDownloaderPlugin.instance?.emitLibraryChanged()
                VideoDownloaderPlugin.removeFailedLinkByUrl(this, normalizedUrl)
                VideoDownloaderPlugin.recordDownloadStat(this, cleanPlatform, if (isAudio) "audio" else "video", bytesCopied)

                NotificationHelper.cancelNotification(this, notifId)
                val notifyFinish = prefs?.getBoolean("notify_download_finish", true) ?: true
                if (notifyFinish) {
                    NotificationHelper.showDownloadFinishedNotification(
                        context = this,
                        title = title,
                        message = "$savedDisplayName saved to $savedFolder",
                        filePath = finalUriStr,
                        isImage = false,
                        isAudio = isAudio,
                        bytesCopied = bytesCopied,
                        folderPath = savedFolder,
                        thumbnailUrl = thumbnail
                    )
                }

                currentDownloadSpeedMb = 0.0
                mainHandler.post {
                    tabInnerFrame?.setFinished()
                    panelMachineCard?.setGlowColor(Color.parseColor("#10B981"))
                    segmentedProgressBar?.setProgressColor(Color.parseColor("#10B981"))
                    isDownloading = false
                    speedArcGaugeView?.setSpeedMb(0f)
                    segmentedProgressBar?.setProgress(100)
                    progressStatusText?.text = "Saved to $savedFolder"
                    progressSpeedText?.text = "READY"
                    progressSpeedText?.setTextColor(Color.parseColor("#34D399"))
                    updateSmartKeyUI()
                    performHapticFeedback(isSuccess = true)

                    val row = finishedActionsLayout
                    if (row != null) {
                        val d = resources.displayMetrics.density
                        row.removeAllViews()
                        row.visibility = View.VISIBLE
                        val openBtn = createMechanicalButton(
                            text = "Open Video",
                            density = d,
                            isAccent = true,
                            isCompact = true,
                            onClick = { openFinishedVideo() }
                        )
                        val dismissBtn = createMechanicalButton(
                            text = "Dismiss",
                            density = d,
                            isCompact = true,
                            onClick = {
                                progressContainer?.visibility = View.GONE
                                row.visibility = View.GONE
                            }
                        ).apply {
                            this.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                                this.leftMargin = (6 * d).toInt()
                            }
                        }
                        row.addView(openBtn)
                        row.addView(dismissBtn)
                    }

                    refreshTodayStatsUI()
                    refreshClipboardHintChip()
                    scheduleAutoClear()
                    mainHandler.postDelayed({ processNextInQueue() }, 800L)
                }

            } catch (t: Throwable) {
                privatePartFile?.let { part ->
                    try { if (part.exists()) part.delete() } catch (_: Exception) {}
                }
                if (targetUri != null) {
                    if (targetUri.scheme == "file") {
                        try { targetUri.path?.let { p -> File(p).delete() } } catch (_: Exception) {}
                    } else {
                        try { contentResolver.delete(targetUri, null, null) } catch (_: Exception) {}
                    }
                }
                currentDownloadSpeedMb = 0.0
                if (isDownloadCancelled || control.cancelled.get()) {
                    mainHandler.post {
                        progressStatusText?.text = "Cancelled"
                        progressSpeedText?.text = ""
                        segmentedProgressBar?.setProgress(0)
                        speedArcGaugeView?.setSpeedMb(0f)
                        tabInnerFrame?.resetToIdle()
                        panelMachineCard?.setGlowColor(Color.parseColor("#2BFFFFFF"))
                        isDownloading = false
                        updateSmartKeyUI()
                        refreshClipboardHintChip()
                    }
                } else {
                    val rawMsg = t.message ?: "Connection error"
                    val shortReason = parseShortServerError(rawMsg)
                    lastFailedUrl = normalizedUrl
                    val failPlat = VideoDownloaderPlugin.detectPlatformName(normalizedUrl)
                    VideoDownloaderPlugin.recordFailedLink(this@FloatingBubbleService, normalizedUrl, failPlat, title, shortReason)
                    VideoDownloaderPlugin.recordFailedStat(this@FloatingBubbleService)
                    val notifyFail = prefs?.getBoolean("notify_download_fail", true) ?: true
                    if (notifyFail) {
                        NotificationHelper.showDownloadFailedNotification(
                            context = this@FloatingBubbleService,
                            title = "Download Failed",
                            message = shortReason,
                            failedUrl = normalizedUrl,
                            quality = effectiveQuality
                        )
                    }
                    mainHandler.post {
                        progressStatusText?.text = shortReason
                        progressSpeedText?.text = "Error"
                        isDownloading = false
                        speedArcGaugeView?.setSpeedMb(0f)
                        tabInnerFrame?.setFailed()
                        panelMachineCard?.setGlowColor(Color.parseColor("#EF4444"))
                        segmentedProgressBar?.setProgressColor(Color.parseColor("#EF4444"))
                        retryBtn?.visibility = View.VISIBLE
                        updateSmartKeyUI()
                        refreshClipboardHintChip()
                        performHapticFeedback(isSuccess = false)
                        mainHandler.postDelayed({ processNextInQueue() }, 1200L)
                    }
                }
            } finally {
                isWaitingForBytes = false
                wakeRetryStatusText = null
                mainHandler.removeCallbacks(downloadWaitTimerRunnable)
                NotificationHelper.cancelNotification(this@FloatingBubbleService, notifId)
                activeDownloadNotifId = -1
                activeDownloadControl = null
                activeTargetPartFile = null
                VideoDownloaderPlugin.activeDownloadControls.remove(normalizedUrl)
                VideoDownloaderPlugin.inFlightDownloads.remove(normalizedUrl)
                activeDownloadConnection = null
                activeDownloadOutputStream = null
                currentDownloadSpeedMb = 0.0
                try { input?.close() } catch (_: Exception) {}
                try { output?.close() } catch (_: Exception) {}
                if (!streamSucceeded || isDownloadCancelled || control.cancelled.get()) {
                    try { conn?.disconnect() } catch (_: Throwable) {}
                }
            }
        }
    }

    private fun scheduleAutoClear() {
        if (!autoClearEnabled) return
        autoClearRunnable?.let { mainHandler.removeCallbacks(it) }
        autoClearRunnable = Runnable {
            if (!isDownloading && (System.currentTimeMillis() - lastTypingTimestamp >= 3800L)) {
                linkEditText?.setText("")
                progressContainer?.visibility = View.GONE
                finishedActionsLayout?.visibility = View.GONE
                progressStatusText?.text = ""
                progressSpeedText?.text = ""
                segmentedProgressBar?.setProgress(0)
                updateSmartKeyUI()
            }
        }
        mainHandler.postDelayed(autoClearRunnable!!, 4000L)
    }

    private fun parseShortServerError(rawErr: String): String {
        if (rawErr.isBlank()) return "Server error"
        try {
            if (rawErr.startsWith("{")) {
                val json = JSONObject(rawErr)
                if (json.has("detail")) {
                    val d = json.getString("detail").trim()
                    if (d.isNotBlank()) return d.take(85)
                }
                if (json.has("error")) {
                    val e = json.getString("error").trim()
                    if (e.isNotBlank()) return e.take(85)
                }
            }
        } catch (_: Exception) {}
        val cleaned = rawErr.replace("\n", " ").trim()
        return if (cleaned.length > 85) cleaned.take(82) + "..." else cleaned
    }

    private fun performHapticFeedback(isSuccess: Boolean) {
        if (!vibrateEnabled) return
        try {
            val audioManager = getSystemService(Context.AUDIO_SERVICE) as? android.media.AudioManager
            if (audioManager != null && audioManager.ringerMode == android.media.AudioManager.RINGER_MODE_SILENT) {
                return
            }

            val hasVibratePermission = androidx.core.content.ContextCompat.checkSelfPermission(
                this,
                android.Manifest.permission.VIBRATE
            ) == android.content.pm.PackageManager.PERMISSION_GRANTED

            if (!hasVibratePermission) return

            val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val vibratorManager = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? android.os.VibratorManager
                vibratorManager?.defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                getSystemService(Context.VIBRATOR_SERVICE) as? android.os.Vibrator
            } ?: return

            if (!vibrator.hasVibrator()) return

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                if (isSuccess) {
                    val effect = android.os.VibrationEffect.createOneShot(45L, android.os.VibrationEffect.DEFAULT_AMPLITUDE)
                    vibrator.vibrate(effect)
                } else {
                    val pattern = longArrayOf(0, 40, 60, 40)
                    val effect = android.os.VibrationEffect.createWaveform(pattern, -1)
                    vibrator.vibrate(effect)
                }
            } else {
                @Suppress("DEPRECATION")
                if (isSuccess) {
                    vibrator.vibrate(45L)
                } else {
                    val pattern = longArrayOf(0, 40, 60, 40)
                    vibrator.vibrate(pattern, -1)
                }
            }
        } catch (_: Exception) {}
    }

    private fun openFinishedVideo() {
        val uriStr = lastFinishedFileUri
        if (!uriStr.isNullOrBlank()) {
            try {
                val playerIntent = Intent(this, VideoPlayerActivity::class.java).apply {
                    this.action = Intent.ACTION_VIEW
                    this.setData(Uri.parse(uriStr))
                    this.putExtra("video_title", "OmniDrop Video")
                    this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                startActivity(playerIntent)
            } catch (_: Exception) {
                val parsed = Uri.parse(uriStr)
                val externalUri = if (parsed.scheme == "file") {
                    try {
                        val privFile = VideoDownloaderPlugin.resolvePrivateVideoFile(this, uriStr)
                            ?: parsed.path?.let { File(it) }
                        if (privFile != null) {
                            androidx.core.content.FileProvider.getUriForFile(this, "${packageName}.fileprovider", privFile)
                        } else parsed
                    } catch (_: Throwable) {
                        parsed
                    }
                } else {
                    parsed
                }
                val intent = Intent(Intent.ACTION_VIEW).apply {
                    this.setDataAndType(externalUri, "video/*")
                    this.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                try {
                    startActivity(intent)
                } catch (_: Exception) {
                    openGalleryFolder()
                }
            }
        }
    }

    private fun openGalleryFolder() {
        try {
            val intent = Intent(Intent.ACTION_VIEW).apply {
                this.setDataAndType(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, "vnd.android.cursor.dir/video")
                this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(intent)
        } catch (_: Exception) {
            val fallback = Intent(Intent.ACTION_MAIN).apply {
                this.addCategory(Intent.CATEGORY_APP_GALLERY)
                this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            try {
                startActivity(fallback)
            } catch (_: Exception) {
                Toast.makeText(this, "Saved inside OmniDrop", Toast.LENGTH_SHORT).show()
            }
        }
    }

    // -------------------------------------------------------------------------
    // 5. NET PING & TRAFFIC MONITORING (Does NOT hit Render /health)
    // -------------------------------------------------------------------------
    private fun measureNetPing() {
        backgroundExecutor.execute {
            try {
                var netElapsed = -1
                try {
                    val resp = VideoDownloaderPlugin.httpRequest(
                        context = this@FloatingBubbleService,
                        method = "GET",
                        url = "https://www.gstatic.com/generate_204",
                        connectTimeoutMs = 5000,
                        readTimeoutMs = 5000,
                        streamBody = false
                    )
                    if (resp.statusCode in 200..204) {
                        netElapsed = resp.elapsedMs.toInt()
                    }
                } catch (_: Throwable) {}

                mainHandler.post {
                    try {
                        if (isServiceDestroyed) return@post
                        netPingMs = netElapsed
                        updateInstrumentUI()
                    } catch (_: Throwable) {}
                }
            } catch (_: Throwable) {}
        }
    }

    private fun formatPingDisplay(pingMs: Int, stateStr: String): String {
        if (stateStr == "SLEEP") return "ZZ"
        if (stateStr == "WAKING") return "WAKE"
        if (stateStr == "NO_RESPONSE" || stateStr == "OFF") return "NO RESP"
        if (stateStr == "SLOW") {
            return if (pingMs >= 0) String.format(Locale.US, "SLOW %.1fs", pingMs / 1000.0) else "SLOW"
        }
        if (pingMs < 0) return "OFF"
        return when {
            pingMs <= 999 -> "${pingMs}ms"
            pingMs < 10000 -> String.format(Locale.US, "%.1fs", pingMs / 1000.0)
            else -> "10s+"
        }
    }

    private fun updateInstrumentUI() {
        tabInnerFrame?.updateStatus(serverState, serverPingMs)

        // Server Instrument
        when (serverState) {
            "ONLINE" -> {
                serverLedDot?.background = createCircleDrawable(Color.parseColor("#10B981"))
                serverStatusText?.text = formatPingDisplay(serverPingMs, serverState)
                serverStatusText?.setTextColor(Color.parseColor("#10B981"))
            }
            "SLOW" -> {
                serverLedDot?.background = createCircleDrawable(Color.parseColor("#F59E0B"))
                serverStatusText?.text = formatPingDisplay(serverPingMs, serverState)
                serverStatusText?.setTextColor(Color.parseColor("#F59E0B"))
            }
            "SLEEP" -> {
                serverLedDot?.background = createCircleDrawable(Color.parseColor("#64748B"))
                serverStatusText?.text = "ZZ SLEEP"
                serverStatusText?.setTextColor(Color.parseColor("#94A3B8"))
            }
            "WAKING" -> {
                serverLedDot?.background = createCircleDrawable(Color.parseColor("#F59E0B"))
                serverStatusText?.text = "WAKE"
                serverStatusText?.setTextColor(Color.parseColor("#F59E0B"))
            }
            else -> {
                serverLedDot?.background = createCircleDrawable(Color.parseColor("#EF4444"))
                serverStatusText?.text = "NO RESP"
                serverStatusText?.setTextColor(Color.parseColor("#EF4444"))
            }
        }

        // Net Instrument
        if (netPingMs >= 0) {
            val netColor = if (netPingMs < 300) Color.parseColor("#10B981") else Color.parseColor("#F59E0B")
            netLedDot?.background = createCircleDrawable(netColor)
            netStatusText?.text = formatPingDisplay(netPingMs, "ONLINE")
            netStatusText?.setTextColor(Color.parseColor("#F8FAFC"))
        } else {
            netLedDot?.background = createCircleDrawable(Color.parseColor("#EF4444"))
            netStatusText?.text = "OFF"
            netStatusText?.setTextColor(Color.parseColor("#EF4444"))
        }

        // Ping Graph
        val sample = when {
            serverPingMs > 0 -> serverPingMs
            netPingMs > 0 -> netPingMs
            else -> 1600
        }
        pingGraphView?.addSample(sample)
    }

    private fun sampleTrafficStats() {
        val now = System.currentTimeMillis()
        val currentRx = TrafficStats.getTotalRxBytes()
        val currentTx = TrafficStats.getTotalTxBytes()

        val timeDiff = now - lastTrafficSampleTime
        if (timeDiff in 500..2000 && lastRxBytes > 0) {
            val rxDiff = (currentRx - lastRxBytes).coerceAtLeast(0)
            val txDiff = (currentTx - lastTxBytes).coerceAtLeast(0)

            val rxSpeed = rxDiff.toDouble() / (timeDiff / 1000.0)
            val txSpeed = txDiff.toDouble() / (timeDiff / 1000.0)

            trafficDnText?.text = formatCappedSpeed(rxSpeed)
            trafficUpText?.text = formatCappedSpeed(txSpeed)
        }

        lastRxBytes = currentRx
        lastTxBytes = currentTx
        lastTrafficSampleTime = now
    }

    private fun formatCappedSpeed(bytesPerSec: Double): String {
        val mb = bytesPerSec / (1024.0 * 1024.0)
        return when {
            mb >= 999.0 -> "999 MB/s"
            mb >= 1.0 -> String.format(Locale.US, "%.1f MB/s", mb)
            bytesPerSec >= 1024.0 -> String.format(Locale.US, "%.0f KB/s", bytesPerSec / 1024.0)
            else -> String.format(Locale.US, "%.0f B/s", bytesPerSec.coerceAtLeast(0.0))
        }
    }

    // -------------------------------------------------------------------------
    // 6. AUTOMATIC SERVER KEEP-ALIVE TIED TO FLOATING TAB (Every 10 minutes)
    // -------------------------------------------------------------------------
    private fun performKeepAlivePing(isManualWake: Boolean = false) {
        try {
            if (isServiceDestroyed) return
            keepAliveHandler?.removeCallbacks(keepAliveRunnable)

            val urlSnapshot = backendUrl.trim()
            val keySnapshot = apiKey.trim()

            if (urlSnapshot.isBlank()) {
                isKeepAlivePinging = false
                keepAliveLastStatus = "OFFLINE"
                keepAliveNextPingTime = 0L
                mainHandler.post {
                    try {
                        serverState = "NO_RESPONSE"
                        serverPingMs = -1
                        updateInstrumentUI()
                        updateKeepAliveUI()
                    } catch (_: Throwable) {}
                }
                return
            }

            isKeepAlivePinging = true
            keepAlivePingStartedAt = System.currentTimeMillis()
            keepAliveLastStatus = "WAKING"
            mainHandler.post {
                try {
                    serverState = "WAKING"
                    updateKeepAliveUI()
                } catch (_: Throwable) {}
            }

            val primarySnap = VideoDownloaderPlugin.normalizeBaseServerUrl(urlSnapshot)
            val endpoint = "$primarySnap/health"
            val pingHeaders = HashMap<String, String>().apply {
                this["User-Agent"] = "OmniDrop-KeepAlive/1.0"
                if (keySnapshot.isNotBlank()) {
                    this["x-api-key"] = keySnapshot
                }
            }
            val resp = VideoDownloaderPlugin.httpRequest(
                context = this@FloatingBubbleService,
                method = "GET",
                url = endpoint,
                headers = pingHeaders,
                connectTimeoutMs = 15000,
                readTimeoutMs = 20000,
                streamBody = false
            )

            val elapsed = resp.elapsedMs.toInt()
            val isSuccess200 = resp.statusCode in 200..299
            val resultStatus = when {
                isSuccess200 && elapsed < 1500 -> "OK"
                isSuccess200 && elapsed <= 10000 -> "SLOW"
                isSuccess200 -> "NO_RESPONSE"
                resp.isTimeout -> "SLEEP"
                else -> "NO_RESPONSE"
            }

            if (isServiceDestroyed) return

            isKeepAlivePinging = false
            val finalElapsed = elapsed
            val finalStatus = resultStatus
            val now = System.currentTimeMillis()
            val nextTime = now + KEEP_ALIVE_INTERVAL_MS

            keepAliveLastPingTime = now
            keepAliveLastPingMs = finalElapsed
            keepAliveLastStatus = finalStatus
            keepAliveNextPingTime = nextTime

            if (isSuccess200 && keepAliveSessionFirstAwakeTime == 0L) {
                keepAliveSessionFirstAwakeTime = now
            }

            val todayDateStr = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(now))
            if (todayDateStr != keepAliveLastDateStr) {
                keepAliveLastDateStr = todayDateStr
                keepAlivePingsToday = 1
            } else {
                keepAlivePingsToday++
            }

            // Track active minutes this month (max 10 per interval, avoid overcounting WAKE NOW clicks)
            var updatedMonthMinutes = -1
            val currentMonthKey = SimpleDateFormat("yyyy-MM", Locale.US).format(Date(now))
            try {
                val p = prefs
                if (p != null) {
                    val savedMonth = p.getString(PREF_KEEP_ALIVE_ACTIVE_MONTH_KEY, "") ?: ""
                    val prevMinutes = if (savedMonth == currentMonthKey) {
                        p.getInt(PREF_KEEP_ALIVE_ACTIVE_MINUTES_MONTH, 0)
                    } else {
                        0
                    }
                    val addMins = if (keepAliveLastActiveBucketTime == 0L) {
                        keepAliveLastActiveBucketTime = now
                        1
                    } else {
                        val diffMins = ((now - keepAliveLastActiveBucketTime) / 60_000L).toInt()
                        if (diffMins >= 1) {
                            keepAliveLastActiveBucketTime = now
                            diffMins.coerceIn(1, 10)
                        } else if (!isManualWake) {
                            keepAliveLastActiveBucketTime = now
                            10
                        } else {
                            0
                        }
                    }
                    updatedMonthMinutes = prevMinutes + addMins
                }
            } catch (_: Throwable) {}

            try {
                prefs?.edit()?.apply {
                    this.putLong(PREF_KEEP_ALIVE_LAST_TIME, keepAliveLastPingTime)
                    this.putInt(PREF_KEEP_ALIVE_LAST_MS, keepAliveLastPingMs)
                    this.putString(PREF_KEEP_ALIVE_LAST_STATUS, keepAliveLastStatus)
                    this.putLong(PREF_KEEP_ALIVE_NEXT_TIME, keepAliveNextPingTime)
                    this.putInt(PREF_KEEP_ALIVE_PINGS_TODAY, keepAlivePingsToday)
                    this.putString(PREF_KEEP_ALIVE_LAST_DATE, keepAliveLastDateStr)
                    if (updatedMonthMinutes >= 0) {
                        this.putString(PREF_KEEP_ALIVE_ACTIVE_MONTH_KEY, currentMonthKey)
                        this.putInt(PREF_KEEP_ALIVE_ACTIVE_MINUTES_MONTH, updatedMonthMinutes)
                    }
                    this.apply()
                }
            } catch (_: Throwable) {}

            mainHandler.post {
                try {
                    if (isServiceDestroyed) return@post
                    when (finalStatus) {
                        "OK" -> {
                            serverPingMs = finalElapsed
                            serverState = "ONLINE"
                            serverReactorView?.triggerFlash()
                            if (finalElapsed > 0) {
                                pingGraphView?.addSample(finalElapsed)
                            }
                        }
                        "SLOW" -> {
                            serverPingMs = finalElapsed
                            serverState = "SLOW"
                            serverReactorView?.triggerFlash()
                            if (finalElapsed > 0) {
                                pingGraphView?.addSample(finalElapsed)
                            }
                        }
                        "SLEEP" -> {
                            serverPingMs = finalElapsed
                            serverState = "SLEEP"
                        }
                        else -> {
                            serverPingMs = finalElapsed
                            serverState = "NO_RESPONSE"
                        }
                    }
                    tabInnerFrame?.updateStatus(serverState, serverPingMs)
                    updateInstrumentUI()
                    updateKeepAliveUI()
                } catch (_: Throwable) {}
            }

            // Optional keep-alive ping for backup server (only if "Keep backup awake too" is enabled)
            val backupSnap = VideoDownloaderPlugin.normalizeBaseServerUrl(backupBackendUrl)
            val backupKeySnap = backupApiKey.trim()
            if (keepBackupAwake && backupSnap.isNotBlank() && backupSnap != VideoDownloaderPlugin.normalizeBaseServerUrl(urlSnapshot)) {
                try {
                    val backupEndpoint = "$backupSnap/health"
                    val backupHeaders = HashMap<String, String>().apply {
                        this["User-Agent"] = "OmniDrop-KeepAlive/1.0"
                        if (backupKeySnap.isNotBlank()) {
                            this["x-api-key"] = backupKeySnap
                        }
                    }
                    VideoDownloaderPlugin.httpRequest(
                        context = this@FloatingBubbleService,
                        method = "GET",
                        url = backupEndpoint,
                        headers = backupHeaders,
                        connectTimeoutMs = 15000,
                        readTimeoutMs = 20000,
                        streamBody = false
                    )
                } catch (_: Throwable) {}
            }

            if (!isServiceDestroyed) {
                keepAliveHandler?.postDelayed(keepAliveRunnable, KEEP_ALIVE_INTERVAL_MS)
            }
        } catch (_: Throwable) {
            isKeepAlivePinging = false
            try {
                if (!isServiceDestroyed && backendUrl.trim().isNotBlank()) {
                    keepAliveHandler?.postDelayed(keepAliveRunnable, KEEP_ALIVE_INTERVAL_MS)
                }
            } catch (_: Throwable) {}
        }
    }

    fun refreshActiveServerUI() {
        mainHandler.post {
            try {
                val role = VideoDownloaderPlugin.getStickyActiveRole(this@FloatingBubbleService)
                if (role == "backup" && backupBackendUrl.trim().isNotBlank() && autoSwitchToBackup) {
                    activeServerStatusText?.text = "BACKUP"
                    activeServerStatusText?.setTextColor(Color.parseColor("#FBBF24"))
                    activeServerLedDot?.background = createCircleDrawable(Color.parseColor("#F59E0B"))
                } else {
                    activeServerStatusText?.text = "PRIMARY"
                    activeServerStatusText?.setTextColor(Color.parseColor("#FF8A65"))
                    val dotColor = when {
                        backendUrl.trim().isBlank() -> Color.parseColor("#64748B")
                        keepAliveLastStatus == "NO_RESPONSE" || keepAliveLastStatus == "OFFLINE" -> Color.parseColor("#EF4444")
                        keepAliveLastStatus == "OK" -> Color.parseColor("#10B981")
                        else -> Color.parseColor("#FF5722")
                    }
                    activeServerLedDot?.background = createCircleDrawable(dotColor)
                }
            } catch (_: Throwable) {}
        }
    }

    private fun updateKeepAliveUI() {
        val now = System.currentTimeMillis()
        val hasUrl = backendUrl.trim().isNotBlank()
        val timeFormat = SimpleDateFormat("HH:mm", Locale.getDefault())

        // Refresh active server badge (PRIMARY vs BACKUP)
        val stickyRole = VideoDownloaderPlugin.getStickyActiveRole(this@FloatingBubbleService)
        if (stickyRole == "backup" && backupBackendUrl.trim().isNotBlank() && autoSwitchToBackup) {
            activeServerStatusText?.text = "BACKUP"
            activeServerStatusText?.setTextColor(Color.parseColor("#FBBF24"))
            activeServerLedDot?.background = createCircleDrawable(Color.parseColor("#F59E0B"))
        } else {
            activeServerStatusText?.text = "PRIMARY"
            activeServerStatusText?.setTextColor(Color.parseColor("#FF8A65"))
            val dotColor = when {
                !hasUrl -> Color.parseColor("#64748B")
                keepAliveLastStatus == "NO_RESPONSE" || keepAliveLastStatus == "OFFLINE" -> Color.parseColor("#EF4444")
                keepAliveLastStatus == "OK" -> Color.parseColor("#10B981")
                else -> Color.parseColor("#FF5722")
            }
            activeServerLedDot?.background = createCircleDrawable(dotColor)
        }

        // 1. LED + Keep-Alive label
        if (isTabEnabled && hasUrl && !isServiceDestroyed) {
            val ledColor = when {
                isKeepAlivePinging -> Color.parseColor("#F59E0B")
                keepAliveLastStatus == "OK" -> Color.parseColor("#10B981")
                keepAliveLastStatus == "SLOW" -> Color.parseColor("#F59E0B")
                keepAliveLastStatus == "SLEEP" -> Color.parseColor("#64748B")
                keepAliveLastStatus == "NO_RESPONSE" || keepAliveLastStatus == "OFFLINE" -> Color.parseColor("#EF4444")
                else -> Color.parseColor("#10B981")
            }
            keepAliveLedDot?.background = createCircleDrawable(ledColor)
            keepAliveStateLabel?.text = "Keep-Alive ON"
            keepAliveStateLabel?.setTextColor(Color.parseColor("#F8FAFC"))
        } else {
            keepAliveLedDot?.background = createCircleDrawable(Color.parseColor("#EF4444"))
            keepAliveStateLabel?.text = if (hasUrl) "Keep-Alive OFF" else "Keep-Alive No URL"
            keepAliveStateLabel?.setTextColor(Color.parseColor("#9CA3AF"))
        }

        // 2. Last Ping line
        if (!hasUrl) {
            keepAliveLastPingLine?.text = "Last ping · no server URL"
            keepAliveLastPingLine?.setTextColor(Color.parseColor("#6B7280"))
        } else if (keepAliveLastPingTime > 0L) {
            val clockStr = timeFormat.format(Date(keepAliveLastPingTime))
            val detailStr = when (keepAliveLastStatus) {
                "OK" -> if (keepAliveLastPingMs >= 0) "${keepAliveLastPingMs}ms · Awake" else "Awake"
                "SLOW" -> {
                    val s = if (keepAliveLastPingMs >= 0) String.format(Locale.US, "%.1fs", keepAliveLastPingMs / 1000.0) else "slow"
                    "Awake · Slow $s"
                }
                "SLEEP" -> "Sleeping"
                "NO_RESPONSE", "OFFLINE" -> "No response"
                else -> if (keepAliveLastPingMs >= 0) "${keepAliveLastPingMs}ms" else "--"
            }
            keepAliveLastPingLine?.text = "Last ping $clockStr · $detailStr"
            keepAliveLastPingLine?.setTextColor(
                when (keepAliveLastStatus) {
                    "SLOW" -> Color.parseColor("#FBBF24")
                    "NO_RESPONSE", "OFFLINE" -> Color.parseColor("#F87171")
                    "OK" -> Color.parseColor("#34D399")
                    else -> Color.parseColor("#CBD5E1")
                }
            )
        } else {
            keepAliveLastPingLine?.text = if (isKeepAlivePinging) "Last ping · checking..." else "Last ping · pending"
            keepAliveLastPingLine?.setTextColor(Color.parseColor("#9CA3AF"))
        }

        // 3. Next Ping MM:SS countdown
        if (hasUrl && keepAliveNextPingTime > 0L && !isKeepAlivePinging) {
            val remSec = ((keepAliveNextPingTime - now) / 1000L).coerceAtLeast(0L)
            val mm = remSec / 60L
            val ss = remSec % 60L
            keepAliveNextPingLine?.text = String.format(Locale.US, "Next ping %02d:%02d", mm, ss)
            keepAliveNextPingLine?.setTextColor(Color.parseColor("#FF8A65"))
        } else if (isKeepAlivePinging) {
            val elapsedSec = ((now - keepAlivePingStartedAt) / 1000L).coerceAtLeast(0L)
            keepAliveNextPingLine?.text = if (elapsedSec >= 3L) "Waking server (${elapsedSec}s)..." else "Checking server..."
            keepAliveNextPingLine?.setTextColor(Color.parseColor("#FBBF24"))
        } else {
            keepAliveNextPingLine?.text = "Next ping --:--"
            keepAliveNextPingLine?.setTextColor(Color.parseColor("#6B7280"))
        }

        // 4. Awake For Xh Ym
        val isAwakeStatus = keepAliveLastStatus == "OK" || keepAliveLastStatus == "SLOW"
        val isAwakeRecent = isAwakeStatus && keepAliveLastPingTime > 0L && (now - keepAliveLastPingTime) <= KEEP_ALIVE_FRESH_WINDOW_MS
        if (isAwakeRecent && keepAliveSessionFirstAwakeTime > 0L) {
            val totalMin = ((now - keepAliveSessionFirstAwakeTime) / 60_000L).coerceAtLeast(0L)
            val hrs = totalMin / 60L
            val mins = totalMin % 60L
            val durStr = if (hrs > 0L) "${hrs}h ${mins}m" else "${mins}m"
            keepAliveAwakeForLine?.text = "Awake for $durStr"
            keepAliveAwakeForLine?.setTextColor(if (keepAliveLastStatus == "SLOW") Color.parseColor("#FBBF24") else Color.parseColor("#34D399"))
        } else if (keepAliveLastStatus == "SLEEP") {
            keepAliveAwakeForLine?.text = "Status · sleeping"
            keepAliveAwakeForLine?.setTextColor(Color.parseColor("#9CA3AF"))
        } else if (keepAliveLastStatus == "NO_RESPONSE" || keepAliveLastStatus == "OFFLINE" || !hasUrl) {
            keepAliveAwakeForLine?.text = "Status · no response"
            keepAliveAwakeForLine?.setTextColor(Color.parseColor("#F87171"))
        } else {
            keepAliveAwakeForLine?.text = "Awake for 0m"
            keepAliveAwakeForLine?.setTextColor(Color.parseColor("#6B7280"))
        }

        // 5. Wake Now button state
        wakeNowBtn?.let { btn ->
            if (isKeepAlivePinging) {
                btn.text = "Waking Server..."
                btn.isEnabled = false
                btn.alpha = 0.72f
            } else {
                btn.text = "Wake Now"
                btn.isEnabled = true
                btn.alpha = 1.0f
            }
        }

        // 6. Reactor View State
        val reactor = serverReactorView ?: return
        when {
            !hasUrl || keepAliveLastStatus == "NO_RESPONSE" || keepAliveLastStatus == "OFFLINE" -> {
                reactor.updateState("NO_RESPONSE", 0, keepAliveLastPingMs)
            }
            isKeepAlivePinging -> {
                val sec = ((now - keepAlivePingStartedAt) / 1000L).toInt().coerceAtLeast(0)
                reactor.updateState("WAKING", sec, keepAliveLastPingMs)
            }
            keepAliveLastStatus == "SLOW" && isAwakeRecent -> {
                reactor.updateState("SLOW", 0, keepAliveLastPingMs)
            }
            isAwakeRecent -> {
                reactor.updateState("AWAKE", 0, keepAliveLastPingMs)
            }
            keepAliveLastStatus == "SLEEP" -> {
                reactor.updateState("SLEEP", 0, keepAliveLastPingMs)
            }
            else -> {
                reactor.updateState("SLEEP", 0, keepAliveLastPingMs)
            }
        }
    }

    private fun createCircleDrawable(color: Int): GradientDrawable {
        return GradientDrawable().apply {
            this.shape = GradientDrawable.OVAL
            this.setColor(color)
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        isServiceDestroyed = true
        isForegroundPromoted = false
        instance = null
        if (isTabEnabled) {
            prefs?.edit()?.apply {
                this.putBoolean("floating_bubble_enabled", false)
                this.apply()
            }
            QuickTileService.updateTile(this)
        }
        if (hasScreenReceiverRegistered) {
            try { unregisterReceiver(screenReceiver) } catch (_: Exception) {}
            hasScreenReceiverRegistered = false
        }
        mainHandler.removeCallbacks(dualPingRunnable)
        mainHandler.removeCallbacks(trafficRunnable)
        mainHandler.removeCallbacks(idleFadeRunnable)
        mainHandler.removeCallbacks(updateCheckRunnable)
        mainHandler.removeCallbacks(downloadWaitTimerRunnable)
        autoClearRunnable?.let { mainHandler.removeCallbacks(it) }
        serverReactorView?.stopAnimations()

        keepAliveHandler?.removeCallbacksAndMessages(null)
        try {
            keepAliveThread?.quitSafely()
        } catch (_: Throwable) {}
        keepAliveHandler = null
        keepAliveThread = null

        removeTabViews()
        backgroundExecutor.shutdownNow()
    }

    private fun checkAppUpdatesInBackground() {
        backgroundExecutor.execute {
            try {
                val resp = VideoDownloaderPlugin.httpRequest(
                    context = this@FloatingBubbleService,
                    method = "GET",
                    url = "https://api.github.com/repos/$GITHUB_REPO/releases/latest",
                    headers = mapOf(
                        "Accept" to "application/vnd.github.v3+json",
                        "User-Agent" to "OmniDrop-Android"
                    ),
                    connectTimeoutMs = 8000,
                    readTimeoutMs = 8000,
                    streamBody = false
                )
                if (resp.statusCode in 200..299) {
                    val responseText = resp.bodyText()
                    val releaseObj = JSONObject(responseText)
                    val tagName = releaseObj.optString("tag_name", "")
                    val body = releaseObj.optString("body", "")

                    val remoteVersionStr = tagName.substringAfterLast(".").filter { it.isDigit() }
                    val remoteCode = remoteVersionStr.toIntOrNull() ?: 0

                    val currentCode = try {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                            packageManager.getPackageInfo(packageName, 0).longVersionCode.toInt()
                        } else {
                            @Suppress("DEPRECATION")
                            packageManager.getPackageInfo(packageName, 0).versionCode
                        }
                    } catch (_: Exception) { 0 }

                    val skippedVersion = prefs?.getInt(PREF_SKIPPED_UPDATE_VERSION, 0) ?: 0
                    val lastNotified = prefs?.getInt(PREF_LAST_NOTIFIED_UPDATE_VERSION, 0) ?: 0

                    if (remoteCode > currentCode && remoteCode != skippedVersion && remoteCode != lastNotified) {
                        showUpdateNotification(tagName, body, remoteCode)
                    }
                }
            } catch (_: Throwable) {}
        }
    }

    private fun showUpdateNotification(tagName: String, releaseNotes: String, remoteCode: Int) {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            val mainClass = Class.forName("com.omnidrop.app.MainActivity")
            val intent = Intent(this, mainClass).apply {
                this.action = Intent.ACTION_VIEW
                this.putExtra("open_tab", "settings")
                this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            }
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            val pi = PendingIntent.getActivity(this, NOTIFICATION_ID_UPDATE, intent, flags)

            val noteSnippet = if (releaseNotes.isNotBlank()) releaseNotes.take(280) else "New version $tagName is ready to install."

            val notif = NotificationCompat.Builder(this, UPDATE_CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle("OmniDrop update ready: $tagName")
                .setContentText(noteSnippet)
                .setStyle(NotificationCompat.BigTextStyle().bigText(if (releaseNotes.isNotBlank()) releaseNotes else "New version $tagName is ready to install. Tap to download and install."))
                .setContentIntent(pi)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .build()

            nm.notify(NOTIFICATION_ID_UPDATE, notif)

            prefs?.edit()?.apply {
                this.putInt(PREF_LAST_NOTIFIED_UPDATE_VERSION, remoteCode)
                this.apply()
            }
        } catch (_: Exception) {}
    }

    // -------------------------------------------------------------------------
    // 6. GAMING OVERLAY CUSTOM VIEWS
    // -------------------------------------------------------------------------

    /**
     * Sleek Gaming-Style Edge Handle:
     * - Dark translucent charcoal pill with subtle border & orange grip bar
     * - Status LED dot
     * - Real-time states: IDLE (ping/ZZ/OFF), DOWNLOADING (OmniDrop orange fill + %), FINISHED (emerald + ✓), FAILED (red + !)
     * - Orange queue count badge
     */
    class EdgeLatchTabView(context: Context, private var isLeft: Boolean) : FrameLayout(context) {
        enum class TabVisualState {
            IDLE,
            DOWNLOADING,
            FINISHED,
            FAILED
        }

        private var visualState = TabVisualState.IDLE
        private var state: String = "OFF"
        private var pingMs: Int = -1
        private var downloadPercent: Int = 0
        private var queueCount: Int = 0
        private var pulseAnimator: ValueAnimator? = null
        private var pulseScale: Float = 1.0f

        private val bodyPaint = Paint(Paint.ANTI_ALIAS_FLAG)
        private val dlFillPaint = Paint(Paint.ANTI_ALIAS_FLAG)
        private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#38FFFFFF")
            this.style = Paint.Style.STROKE
            this.strokeWidth = 1.25f * context.resources.displayMetrics.density
        }
        private val gripBarPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#FF5722")
            this.style = Paint.Style.FILL
        }
        private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#F8FAFC")
            this.textSize = 10f * context.resources.displayMetrics.scaledDensity
            this.typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            this.textAlign = Paint.Align.CENTER
        }
        private val subTextPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#9CA3AF")
            this.textSize = 8f * context.resources.displayMetrics.scaledDensity
            this.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            this.textAlign = Paint.Align.CENTER
        }
        private val symbolPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.WHITE
            this.textSize = 17f * context.resources.displayMetrics.scaledDensity
            this.typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            this.textAlign = Paint.Align.CENTER
        }
        private val ledPaint = Paint(Paint.ANTI_ALIAS_FLAG)
        private val ledHaloPaint = Paint(Paint.ANTI_ALIAS_FLAG)
        private val badgeBgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#FF5722")
        }
        private val badgeBorderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#14161D")
            this.style = Paint.Style.STROKE
            this.strokeWidth = 1.5f * context.resources.displayMetrics.density
        }
        private val badgeTextPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.WHITE
            this.textSize = 8.5f * context.resources.displayMetrics.scaledDensity
            this.typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            this.textAlign = Paint.Align.CENTER
        }

        init {
            setWillNotDraw(false)
        }

        fun setIsLeft(left: Boolean) {
            isLeft = left
            postInvalidate()
        }

        fun updateStatus(srvState: String, ping: Int) {
            state = srvState
            pingMs = ping
            if (visualState == TabVisualState.IDLE) {
                postInvalidate()
            }
        }

        fun setDownloading(percent: Int) {
            visualState = TabVisualState.DOWNLOADING
            downloadPercent = percent.coerceIn(0, 100)
            pulseAnimator?.cancel()
            pulseScale = 1.0f
            scaleX = 1.0f
            scaleY = 1.0f
            postInvalidate()
        }

        fun setFinished() {
            visualState = TabVisualState.FINISHED
            startPulseAnimation()
            postInvalidate()
        }

        fun setFailed() {
            visualState = TabVisualState.FAILED
            startPulseAnimation()
            postInvalidate()
        }

        fun isFinishedOrFailed(): Boolean {
            return visualState == TabVisualState.FINISHED || visualState == TabVisualState.FAILED
        }

        fun resetToIdle() {
            visualState = TabVisualState.IDLE
            pulseAnimator?.cancel()
            pulseScale = 1.0f
            scaleX = 1.0f
            scaleY = 1.0f
            postInvalidate()
        }

        fun setQueueCount(count: Int) {
            queueCount = count
            postInvalidate()
        }

        private fun startPulseAnimation() {
            pulseAnimator?.cancel()
            val anim = ValueAnimator.ofFloat(1.0f, 1.12f, 1.0f).apply {
                this.duration = 420L
                this.repeatCount = 2
                this.addUpdateListener { va ->
                    val v = va.animatedValue as Float
                    pulseScale = v
                    scaleX = v
                    scaleY = v
                }
            }
            pulseAnimator = anim
            anim.start()
        }

        override fun onDetachedFromWindow() {
            pulseAnimator?.cancel()
            pulseAnimator = null
            super.onDetachedFromWindow()
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val w = width.toFloat()
            val h = height.toFloat()
            if (w <= 0 || h <= 0) return

            val density = context.resources.displayMetrics.density
            val r = 15f * density

            val path = Path()
            val radii = if (isLeft) {
                floatArrayOf(0f, 0f, r, r, r, r, 0f, 0f)
            } else {
                floatArrayOf(r, r, 0f, 0f, 0f, 0f, r, r)
            }
            val tabRect = RectF(0f, 0f, w, h)
            path.addRoundRect(tabRect, radii, Path.Direction.CW)

            // 1. Dark Translucent Charcoal Body
            when (visualState) {
                TabVisualState.FINISHED -> {
                    bodyPaint.shader = LinearGradient(0f, 0f, w, h, Color.parseColor("#10B981"), Color.parseColor("#047857"), Shader.TileMode.CLAMP)
                    canvas.drawPath(path, bodyPaint)
                }
                TabVisualState.FAILED -> {
                    bodyPaint.shader = LinearGradient(0f, 0f, w, h, Color.parseColor("#EF4444"), Color.parseColor("#991B1B"), Shader.TileMode.CLAMP)
                    canvas.drawPath(path, bodyPaint)
                }
                else -> {
                    bodyPaint.shader = LinearGradient(0f, 0f, w, h, Color.parseColor("#E614161D"), Color.parseColor("#F01D202A"), Shader.TileMode.CLAMP)
                    canvas.drawPath(path, bodyPaint)

                    if (visualState == TabVisualState.DOWNLOADING) {
                        val fillTop = h * (1f - (downloadPercent / 100f))
                        canvas.save()
                        canvas.clipPath(path)
                        dlFillPaint.shader = LinearGradient(0f, fillTop, 0f, h, Color.parseColor("#FF6D38"), Color.parseColor("#E64A19"), Shader.TileMode.CLAMP)
                        dlFillPaint.alpha = 205
                        canvas.drawRect(0f, fillTop, w, h, dlFillPaint)
                        canvas.restore()
                    }
                }
            }

            // 2. Subtle Border & Inner Accent Grip
            borderPaint.color = when (visualState) {
                TabVisualState.FINISHED -> Color.parseColor("#6EE7B7")
                TabVisualState.FAILED -> Color.parseColor("#FCA5A5")
                TabVisualState.DOWNLOADING -> Color.parseColor("#FF8A65")
                else -> Color.parseColor("#38FFFFFF")
            }
            canvas.drawPath(path, borderPaint)

            if (visualState == TabVisualState.IDLE) {
                val gripW = 2.5f * density
                val gripX = if (isLeft) w - (4.5f * density) - gripW else (4.5f * density)
                val gripRect = RectF(gripX, h * 0.34f, gripX + gripW, h * 0.66f)
                gripBarPaint.color = Color.parseColor("#99FF5722")
                canvas.drawRoundRect(gripRect, gripW, gripW, gripBarPaint)
            }

            val scale = (h / (74f * density)).coerceIn(0.75f, 1.35f)
            textPaint.textSize = (10f * scale) * context.resources.displayMetrics.scaledDensity
            subTextPaint.textSize = (8f * scale) * context.resources.displayMetrics.scaledDensity

            // 3. Status LED Dot with soft halo
            val ledColor = when (visualState) {
                TabVisualState.FINISHED -> Color.parseColor("#A7F3D0")
                TabVisualState.FAILED -> Color.parseColor("#FECACA")
                TabVisualState.DOWNLOADING -> Color.parseColor("#FFAB91")
                else -> when (state) {
                    "ONLINE" -> Color.parseColor("#10B981")
                    "SLOW", "WAKING", "SLEEP" -> Color.parseColor("#F59E0B")
                    else -> Color.parseColor("#EF4444")
                }
            }
            ledHaloPaint.color = ledColor
            ledHaloPaint.alpha = 70
            canvas.drawCircle(w * 0.5f, h * 0.21f, 5.5f * density * scale, ledHaloPaint)
            ledPaint.color = ledColor
            canvas.drawCircle(w * 0.5f, h * 0.21f, 3.2f * density * scale, ledPaint)

            // 4. Center Display Text / Symbol
            val textY = h * 0.61f
            when (visualState) {
                TabVisualState.FINISHED -> {
                    symbolPaint.textSize = (16f * scale) * context.resources.displayMetrics.scaledDensity
                    canvas.drawText("✓", w * 0.5f, textY + (2f * density * scale), symbolPaint)
                }
                TabVisualState.FAILED -> {
                    symbolPaint.textSize = (18f * scale) * context.resources.displayMetrics.scaledDensity
                    canvas.drawText("!", w * 0.5f, textY + (2f * density * scale), symbolPaint)
                }
                TabVisualState.DOWNLOADING -> {
                    textPaint.color = Color.WHITE
                    canvas.drawText("${downloadPercent}%", w * 0.5f, textY, textPaint)
                }
                TabVisualState.IDLE -> {
                    when (state) {
                        "ONLINE" -> {
                            textPaint.color = Color.parseColor("#F8FAFC")
                            val display = if (pingMs in 0..999) "$pingMs" else if (pingMs > 999) String.format(Locale.US, "%.1fs", pingMs / 1000.0) else "—"
                            canvas.drawText(display, w * 0.5f, textY, textPaint)
                            if (pingMs in 0..999) {
                                canvas.drawText("ms", w * 0.5f, textY + (11f * density * scale), subTextPaint)
                            }
                        }
                        "SLOW" -> {
                            textPaint.color = Color.parseColor("#FBBF24")
                            val display = if (pingMs >= 0) String.format(Locale.US, "%.1fs", pingMs / 1000.0) else "SLOW"
                            canvas.drawText(display, w * 0.5f, textY, textPaint)
                        }
                        "SLEEP" -> {
                            textPaint.color = Color.parseColor("#9CA3AF")
                            canvas.drawText("ZZ", w * 0.5f, textY, textPaint)
                        }
                        "WAKING" -> {
                            textPaint.color = Color.parseColor("#FBBF24")
                            canvas.drawText("...", w * 0.5f, textY, textPaint)
                        }
                        else -> {
                            textPaint.color = Color.parseColor("#F87171")
                            canvas.drawText("ERR", w * 0.5f, textY, textPaint)
                        }
                    }
                }
            }

            // 5. Orange Queue Badge
            if (queueCount > 0) {
                val badgeX = if (isLeft) w - (8f * density) else (8f * density)
                val badgeY = 9f * density
                val badgeR = 6.5f * density
                canvas.drawCircle(badgeX, badgeY, badgeR, badgeBgPaint)
                canvas.drawCircle(badgeX, badgeY, badgeR, badgeBorderPaint)
                canvas.drawText("$queueCount", badgeX, badgeY + (3f * density), badgeTextPaint)
            }
        }
    }

    /**
     * Gaming Overlay Translucent Charcoal Card with Rounded Corners and Subtle Rim Border
     */
    class MachineCardView(context: Context) : FrameLayout(context) {
        private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG)
        private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#2BFFFFFF")
            this.style = Paint.Style.STROKE
            this.strokeWidth = 1.25f * context.resources.displayMetrics.density
        }
        private val topSheenPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#18FFFFFF")
            this.style = Paint.Style.STROKE
            this.strokeWidth = 1f * context.resources.displayMetrics.density
        }

        init {
            setWillNotDraw(false)
        }

        fun setGlowColor(color: Int) {
            borderPaint.color = color
            postInvalidate()
        }

        override fun onDraw(canvas: Canvas) {
            val w = width.toFloat()
            val h = height.toFloat()
            if (w <= 0 || h <= 0) return

            val density = context.resources.displayMetrics.density
            val r = 22f * density
            val inset = 0.75f * density
            val rect = RectF(inset, inset, w - inset, h - inset)

            // 1. Dark Translucent Charcoal Gradient
            bgPaint.shader = LinearGradient(
                0f, 0f, 0f, h,
                Color.parseColor("#EC12141A"),
                Color.parseColor("#F2191C25"),
                Shader.TileMode.CLAMP
            )
            canvas.drawRoundRect(rect, r, r, bgPaint)

            // 2. Subtle Top Inner Highlight
            val sheenInset = 2f * density
            canvas.drawLine(r, sheenInset, w - r, sheenInset, topSheenPaint)

            // 3. Crisp Border
            canvas.drawRoundRect(rect, r, r, borderPaint)

            super.onDraw(canvas)
        }
    }

    /**
     * Smooth Animated Gaming Download Progress Bar with Percentage Transitions & Shimmer
     */
    class SegmentedProgressBar(context: Context) : View(context) {
        private var targetPercent: Int = 0
        private var displayedPercent: Float = 0f
        private var shimmerPhase: Float = 0f
        private var barColor: Int = Color.parseColor("#FF5722")
        private var progressAnimator: ValueAnimator? = null
        private var shimmerAnimator: ValueAnimator? = null

        private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#242938")
            this.style = Paint.Style.FILL
        }
        private val activePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.style = Paint.Style.FILL
        }
        private val shimmerPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.style = Paint.Style.FILL
        }
        private val clipPath = Path()

        init {
            setWillNotDraw(false)
        }

        fun setProgress(pct: Int) {
            val clamped = pct.coerceIn(0, 100)
            targetPercent = clamped

            if (clamped == 0) {
                progressAnimator?.cancel()
                displayedPercent = 0f
                stopShimmer()
                postInvalidate()
                return
            }

            if (clamped in 1..99) {
                startShimmerIfNeeded()
            } else {
                stopShimmer()
            }

            val startVal = displayedPercent
            if (Math.abs(clamped.toFloat() - startVal) < 0.25f) {
                displayedPercent = clamped.toFloat()
                postInvalidate()
                return
            }

            post {
                progressAnimator?.cancel()
                progressAnimator = ValueAnimator.ofFloat(displayedPercent, clamped.toFloat()).apply {
                    this.duration = 220L
                    this.interpolator = DecelerateInterpolator()
                    this.addUpdateListener { va ->
                        displayedPercent = va.animatedValue as Float
                        invalidate()
                    }
                    this.start()
                }
            }
        }

        fun setProgressColor(color: Int) {
            barColor = color
            postInvalidate()
        }

        private fun startShimmerIfNeeded() {
            if (shimmerAnimator?.isRunning == true) return
            post {
                if (shimmerAnimator?.isRunning == true || targetPercent <= 0 || targetPercent >= 100) return@post
                shimmerAnimator = ValueAnimator.ofFloat(-0.35f, 1.35f).apply {
                    this.duration = 1250L
                    this.repeatCount = ValueAnimator.INFINITE
                    this.interpolator = LinearInterpolator()
                    this.addUpdateListener { va ->
                        shimmerPhase = va.animatedValue as Float
                        invalidate()
                    }
                    this.start()
                }
            }
        }

        private fun stopShimmer() {
            post {
                shimmerAnimator?.cancel()
                shimmerAnimator = null
            }
        }

        override fun onDetachedFromWindow() {
            progressAnimator?.cancel()
            progressAnimator = null
            shimmerAnimator?.cancel()
            shimmerAnimator = null
            super.onDetachedFromWindow()
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val w = width.toFloat()
            val h = height.toFloat()
            if (w <= 0 || h <= 0) return

            val radius = h * 0.5f
            val trackRect = RectF(0f, 0f, w, h)
            canvas.drawRoundRect(trackRect, radius, radius, trackPaint)

            val fraction = (displayedPercent / 100f).coerceIn(0f, 1f)
            if (fraction <= 0.002f) return

            val fillW = (w * fraction).coerceAtLeast(h)
            val fillRect = RectF(0f, 0f, fillW.coerceAtMost(w), h)

            val isDefaultOrange = (barColor == Color.parseColor("#FF5722"))
            activePaint.shader = if (isDefaultOrange) {
                LinearGradient(0f, 0f, fillRect.right, 0f, Color.parseColor("#FF5722"), Color.parseColor("#FF8A65"), Shader.TileMode.CLAMP)
            } else {
                null
            }
            activePaint.color = barColor
            canvas.drawRoundRect(fillRect, radius, radius, activePaint)

            if (targetPercent in 1..99 && shimmerAnimator?.isRunning == true) {
                clipPath.reset()
                clipPath.addRoundRect(fillRect, radius, radius, Path.Direction.CW)
                canvas.save()
                canvas.clipPath(clipPath)
                val bandW = w * 0.25f
                val cx = shimmerPhase * fillRect.right
                shimmerPaint.shader = LinearGradient(
                    cx - bandW, 0f, cx + bandW, 0f,
                    intArrayOf(Color.TRANSPARENT, Color.parseColor("#4DFFFFFF"), Color.TRANSPARENT),
                    null,
                    Shader.TileMode.CLAMP
                )
                canvas.drawRect(fillRect, shimmerPaint)
                canvas.restore()
            }
        }
    }

    /**
     * Modern Network Latency Sparkline Card with 400ms & 1.5s Thresholds
     */
    class PingGraphView(context: Context) : View(context) {
        private val samples = ArrayList<Int>(30)
        private val maxSamples = 30
        private val density = context.resources.displayMetrics.density
        private val scaledDensity = context.resources.displayMetrics.scaledDensity

        private val linePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.style = Paint.Style.STROKE
            this.strokeWidth = 2.2f * density
            this.strokeCap = Paint.Cap.ROUND
            this.strokeJoin = Paint.Join.ROUND
        }
        private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.style = Paint.Style.FILL
        }
        private val dotPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#FF8A65")
            this.style = Paint.Style.FILL
        }
        private val thresholdPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.style = Paint.Style.STROKE
            this.color = Color.parseColor("#1DFFFFFF")
            this.strokeWidth = 1f * density
        }
        private val thresholdTextPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#6B7280")
            this.textSize = 7.5f * scaledDensity
            this.typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            this.textAlign = Paint.Align.RIGHT
        }
        private val titleTextPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#7C8596")
            this.textSize = 8f * scaledDensity
            this.typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            this.textAlign = Paint.Align.LEFT
        }
        private val linePath = Path()
        private val fillPath = Path()

        init {
            this.background = GradientDrawable().apply {
                this.shape = GradientDrawable.RECTANGLE
                this.cornerRadius = 12f * density
                this.setColor(Color.parseColor("#CC161922"))
                this.setStroke((1 * density).toInt(), Color.parseColor("#1EFFFFFF"))
            }
        }

        fun addSample(pingMs: Int) {
            if (samples.size >= maxSamples) {
                samples.removeAt(0)
            }
            samples.add(pingMs)
            postInvalidate()
        }

        private fun pingToY(pingMs: Float, h: Float): Float {
            val maxPing = 1800f
            val minPing = 0f
            val clamped = pingMs.coerceIn(minPing, maxPing)
            val norm = 1f - ((clamped - minPing) / (maxPing - minPing))
            return (norm * (h * 0.72f)) + (h * 0.16f)
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val w = width.toFloat()
            val h = height.toFloat()
            if (w <= 0 || h <= 0) return

            canvas.drawText("LATENCY", 9f * density, 12f * density, titleTextPaint)

            val y400 = pingToY(400f, h)
            val y1500 = pingToY(1500f, h)
            canvas.drawLine(0f, y400, w, y400, thresholdPaint)
            canvas.drawText("400ms", w - (6f * density), y400 - (2f * density), thresholdTextPaint)

            canvas.drawLine(0f, y1500, w, y1500, thresholdPaint)
            canvas.drawText("1.5s", w - (6f * density), y1500 + (8f * density), thresholdTextPaint)

            if (samples.size < 2) return

            linePath.reset()
            fillPath.reset()

            val stepX = w / (maxSamples - 1).toFloat()
            val startIndex = maxSamples - samples.size
            var lastY = h * 0.5f

            for (i in samples.indices) {
                val x = (startIndex + i) * stepX
                val y = pingToY(samples[i].toFloat(), h)
                lastY = y

                if (i == 0) {
                    linePath.moveTo(x, y)
                    fillPath.moveTo(x, h)
                    fillPath.lineTo(x, y)
                } else {
                    linePath.lineTo(x, y)
                    fillPath.lineTo(x, y)
                }
            }

            val lastX = (startIndex + samples.size - 1) * stepX
            fillPath.lineTo(lastX, h)
            fillPath.close()

            fillPaint.shader = LinearGradient(0f, 0f, 0f, h, Color.parseColor("#3DFF5722"), Color.parseColor("#00FF5722"), Shader.TileMode.CLAMP)
            canvas.drawPath(fillPath, fillPaint)

            linePaint.shader = LinearGradient(0f, 0f, w, 0f, Color.parseColor("#FF5722"), Color.parseColor("#FF8A65"), Shader.TileMode.CLAMP)
            canvas.drawPath(linePath, linePaint)

            canvas.drawCircle(lastX - (2f * density), lastY, 3f * density, dotPaint)
        }
    }

    /**
     * Circular Server Status Ring
     * - AWAKE: emerald ring with breathing halo
     * - WAKING: amber rotating comet arcs with elapsed seconds
     * - SLEEP: slate ring
     * - NO_RESPONSE / OFFLINE: red ring
     * - Flashes smoothly when ping succeeds
     */
    class ServerReactorView(context: Context) : View(context) {
        private val density = context.resources.displayMetrics.density
        private val scaledDensity = context.resources.displayMetrics.scaledDensity

        private var mode: String = "SLEEP" // AWAKE, SLOW, WAKING, SLEEP, NO_RESPONSE
        private var wakingSeconds: Int = 0
        private var lastLatencyMs: Int = -1
        private var animPhase: Float = 0f
        private var flashAlpha: Float = 0f

        private var loopAnimator: ValueAnimator? = null
        private var flashAnimator: ValueAnimator? = null

        private val coreBgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#13161E")
            this.style = Paint.Style.FILL
        }
        private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#252B3B")
            this.style = Paint.Style.STROKE
            this.strokeWidth = 4.2f * density
        }
        private val ringPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.style = Paint.Style.STROKE
            this.strokeCap = Paint.Cap.ROUND
            this.strokeWidth = 4.2f * density
        }
        private val pulseHaloPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.style = Paint.Style.STROKE
            this.strokeWidth = 2f * density
        }
        private val flashPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.style = Paint.Style.STROKE
            this.color = Color.parseColor("#6EE7B7")
            this.strokeWidth = 5.5f * density
        }
        private val primaryTextPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            this.textAlign = Paint.Align.CENTER
            this.textSize = 9.5f * scaledDensity
        }
        private val subTextPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            this.textAlign = Paint.Align.CENTER
            this.textSize = 8f * scaledDensity
        }

        fun updateState(newMode: String, wakingSec: Int, latencyMs: Int = -1) {
            val changed = (mode != newMode) || (wakingSeconds != wakingSec) || (lastLatencyMs != latencyMs)
            mode = newMode
            wakingSeconds = wakingSec
            lastLatencyMs = latencyMs
            if (changed) {
                postInvalidate()
            }
        }

        fun startAnimations() {
            if (loopAnimator?.isRunning == true) return
            loopAnimator = ValueAnimator.ofFloat(0f, 360f).apply {
                this.duration = 2400L
                this.repeatCount = ValueAnimator.INFINITE
                this.interpolator = LinearInterpolator()
                this.addUpdateListener { va ->
                    animPhase = va.animatedValue as Float
                    if (mode == "AWAKE" || mode == "SLOW" || mode == "WAKING") {
                        invalidate()
                    }
                }
                this.start()
            }
        }

        fun stopAnimations() {
            loopAnimator?.cancel()
            loopAnimator = null
            flashAnimator?.cancel()
            flashAnimator = null
        }

        fun triggerFlash() {
            flashAnimator?.cancel()
            flashAnimator = ValueAnimator.ofFloat(1f, 0f).apply {
                this.duration = 650L
                this.addUpdateListener { va ->
                    flashAlpha = va.animatedValue as Float
                    invalidate()
                }
                this.start()
            }
        }

        override fun onDetachedFromWindow() {
            stopAnimations()
            super.onDetachedFromWindow()
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val w = width.toFloat()
            val h = height.toFloat()
            if (w <= 0 || h <= 0) return

            val cx = w * 0.5f
            val cy = h * 0.5f
            val radius = (Math.min(w, h) * 0.5f) - (6f * density)

            canvas.drawCircle(cx, cy, radius, coreBgPaint)
            canvas.drawCircle(cx, cy, radius, trackPaint)

            val oval = RectF(cx - radius, cy - radius, cx + radius, cy + radius)
            val pulseNorm = (Math.sin(Math.toRadians(animPhase.toDouble())).toFloat() + 1f) * 0.5f

            when (mode) {
                "AWAKE" -> {
                    val alpha = (155 + (100 * pulseNorm)).toInt().coerceIn(0, 255)
                    ringPaint.color = Color.parseColor("#10B981")
                    ringPaint.alpha = alpha
                    canvas.drawCircle(cx, cy, radius, ringPaint)

                    pulseHaloPaint.color = Color.parseColor("#34D399")
                    pulseHaloPaint.alpha = (35 + (80 * pulseNorm)).toInt().coerceIn(0, 255)
                    canvas.drawCircle(cx, cy, radius + (2.2f * density * pulseNorm), pulseHaloPaint)

                    primaryTextPaint.color = Color.parseColor("#34D399")
                    canvas.drawText("AWAKE", cx, cy + (3.5f * density), primaryTextPaint)
                }
                "SLOW" -> {
                    val alpha = (160 + (95 * pulseNorm)).toInt().coerceIn(0, 255)
                    ringPaint.color = Color.parseColor("#F59E0B")
                    ringPaint.alpha = alpha
                    canvas.drawCircle(cx, cy, radius, ringPaint)

                    primaryTextPaint.color = Color.parseColor("#FBBF24")
                    canvas.drawText("AWAKE", cx, cy - (1.5f * density), primaryTextPaint)
                    subTextPaint.color = Color.parseColor("#FDE68A")
                    val slowSecStr = if (lastLatencyMs >= 0) String.format(Locale.US, "SLOW %.1fs", lastLatencyMs / 1000.0) else "SLOW"
                    canvas.drawText(slowSecStr, cx, cy + (9.5f * density), subTextPaint)
                }
                "WAKING" -> {
                    ringPaint.color = Color.parseColor("#FF5722")
                    ringPaint.alpha = 255
                    canvas.drawArc(oval, animPhase, 140f, false, ringPaint)
                    canvas.drawArc(oval, animPhase + 180f, 90f, false, ringPaint)

                    primaryTextPaint.color = Color.parseColor("#FF8A65")
                    if (wakingSeconds > 3) {
                        canvas.drawText("WAKING", cx, cy - (1.5f * density), primaryTextPaint)
                        subTextPaint.color = Color.parseColor("#FFAB91")
                        canvas.drawText("${wakingSeconds}s", cx, cy + (10f * density), subTextPaint)
                    } else {
                        canvas.drawText("WAKING", cx, cy + (3.5f * density), primaryTextPaint)
                    }
                }
                "NO_RESPONSE", "OFFLINE" -> {
                    ringPaint.color = Color.parseColor("#EF4444")
                    ringPaint.alpha = 230
                    canvas.drawCircle(cx, cy, radius, ringPaint)

                    primaryTextPaint.color = Color.parseColor("#F87171")
                    canvas.drawText("OFFLINE", cx, cy + (3.5f * density), primaryTextPaint)
                }
                else -> {
                    ringPaint.color = Color.parseColor("#6B7280")
                    ringPaint.alpha = 180
                    canvas.drawCircle(cx, cy, radius, ringPaint)

                    primaryTextPaint.color = Color.parseColor("#9CA3AF")
                    canvas.drawText("SLEEP", cx, cy + (3.5f * density), primaryTextPaint)
                }
            }

            if (flashAlpha > 0.01f) {
                flashPaint.alpha = (flashAlpha * 230f).toInt().coerceIn(0, 255)
                canvas.drawCircle(cx, cy, radius + (1.5f * density * flashAlpha), flashPaint)
            }
        }
    }

    /**
     * Smoothly Animated Speedometer Arc Gauge showing live download speed in MB/s
     */
    class SpeedArcGaugeView(context: Context) : View(context) {
        private val density = context.resources.displayMetrics.density
        private val scaledDensity = context.resources.displayMetrics.scaledDensity
        private var targetSpeedMb: Float = 0f
        private var displayedSpeedMb: Float = 0f
        private var speedAnimator: ValueAnimator? = null

        private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#252B3B")
            this.style = Paint.Style.STROKE
            this.strokeCap = Paint.Cap.ROUND
            this.strokeWidth = 4.8f * density
        }
        private val activePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.style = Paint.Style.STROKE
            this.strokeCap = Paint.Cap.ROUND
            this.strokeWidth = 4.8f * density
        }
        private val valuePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#F8FAFC")
            this.typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            this.textAlign = Paint.Align.CENTER
            this.textSize = 12.5f * scaledDensity
        }
        private val unitPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.parseColor("#9CA3AF")
            this.typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            this.textAlign = Paint.Align.CENTER
            this.textSize = 7.5f * scaledDensity
        }

        fun setSpeedMb(mbPerSec: Float) {
            val next = mbPerSec.coerceAtLeast(0f)
            if (Math.abs(next - targetSpeedMb) <= 0.01f && !(next == 0f && targetSpeedMb != 0f)) {
                return
            }
            targetSpeedMb = next
            if (next == 0f) {
                speedAnimator?.cancel()
                displayedSpeedMb = 0f
                postInvalidate()
                return
            }
            post {
                speedAnimator?.cancel()
                speedAnimator = ValueAnimator.ofFloat(displayedSpeedMb, next).apply {
                    this.duration = 240L
                    this.interpolator = DecelerateInterpolator()
                    this.addUpdateListener { va ->
                        displayedSpeedMb = va.animatedValue as Float
                        invalidate()
                    }
                    this.start()
                }
            }
        }

        override fun onDetachedFromWindow() {
            speedAnimator?.cancel()
            speedAnimator = null
            super.onDetachedFromWindow()
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val w = width.toFloat()
            val h = height.toFloat()
            if (w <= 0 || h <= 0) return

            val pad = 6f * density
            val diameter = Math.min(w - pad * 2f, (h - pad) * 1.15f)
            val left = (w - diameter) * 0.5f
            val top = pad
            val oval = RectF(left, top, left + diameter, top + diameter)

            canvas.drawArc(oval, 150f, 240f, false, trackPaint)

            val maxScale = 25f
            val fraction = (displayedSpeedMb / maxScale).coerceIn(0f, 1f)
            if (fraction > 0.005f) {
                activePaint.shader = LinearGradient(
                    left, top, left + diameter, top,
                    Color.parseColor("#FF5722"),
                    Color.parseColor("#FFB300"),
                    Shader.TileMode.CLAMP
                )
                canvas.drawArc(oval, 150f, 240f * fraction, false, activePaint)
            }

            val cx = w * 0.5f
            val cy = top + diameter * 0.54f
            val speedStr = when {
                displayedSpeedMb <= 0.01f -> "0.0"
                displayedSpeedMb >= 100f -> String.format(Locale.US, "%.0f", displayedSpeedMb)
                else -> String.format(Locale.US, "%.1f", displayedSpeedMb)
            }
            valuePaint.color = if (displayedSpeedMb > 0.05f) Color.parseColor("#FF8A65") else Color.parseColor("#CBD5E1")
            canvas.drawText(speedStr, cx, cy, valuePaint)
            canvas.drawText("MB/s", cx, cy + (10f * density), unitPaint)
        }
    }
}
