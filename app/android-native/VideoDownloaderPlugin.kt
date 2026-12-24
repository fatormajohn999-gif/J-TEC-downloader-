package com.omnidrop.app.plugin

import android.Manifest
import android.app.Activity
import android.app.StatusBarManager
import android.content.ComponentName
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.drawable.Icon
import android.media.MediaMetadataRetriever
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.view.WindowManager
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.Executor
import java.util.function.Consumer
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.util.Size
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.os.ParcelFileDescriptor
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import javax.net.ssl.SSLException
import org.json.JSONArray
import org.json.JSONObject
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@CapacitorPlugin(name = "VideoDownloader")
class VideoDownloaderPlugin : Plugin() {

    companion object {
        var lastReceivedUrl: String? = null
        var instance: VideoDownloaderPlugin? = null
        const val PREFS_NAME = "omnidrop_native_prefs"
        const val PREF_HISTORY_KEY = "native_download_history"
        const val PREFS_METADATA_NAME = "omnidrop_video_metadata"
        const val PREF_METADATA_MAP = "video_metadata_map"

        const val PREF_FAILED_LINKS_KEY = "native_failed_links"
        const val PREF_FAVORITES_KEY = "native_favorites_set"
        const val PREF_COLLECTIONS_KEY = "native_collections_list"
        const val PREF_STATS_RECORDS_KEY = "native_download_stats_records"
        const val PREF_STATS_SUMMARY_KEY = "native_download_stats_summary"

        const val PREF_GATEWAY_URL = "gateway_url"
        const val PREF_BACKUP_URL = "backup_backend_url"
        const val PREF_BACKUP_API_KEY = "backup_api_key"
        const val PREF_AUTO_SWITCH_BACKUP = "auto_switch_backup"
        const val PREF_KEEP_BACKUP_AWAKE = "keep_backup_awake"
        const val PREF_ACTIVE_SERVER = "active_server_role"
        const val PREF_ACTIVE_SERVER_AT = "active_server_set_at"
        const val STICKY_BACKUP_WINDOW_MS = 600_000L

        private const val DEV_SECURE_PREFS_NAME = "omnidrop_dev_secure"
        private const val DEV_SECURE_TOKEN_KEY = "dev_session_enc_v1"
        private const val DEV_KEYSTORE_ALIAS = "omnidrop_dev_session_aes_key"
        private const val DEV_LOCAL_VAULT_PREF_KEY = "local_dev_auth_vault_enc_v1"
        private const val DEV_LOCAL_VAULT_KEYSTORE_ALIAS = "omnidrop_local_dev_vault_aes_key"

        const val REQUEST_CODE_DELETE = 7101
        const val REQUEST_CODE_RENAME = 7102

        // In-flight download lock keyed by normalized sourceUrl
        val inFlightDownloads = ConcurrentHashMap<String, Boolean>()

        data class ActiveDownloadControl(
            val normalizedUrl: String,
            val notifId: Int,
            val cancelled: java.util.concurrent.atomic.AtomicBoolean = java.util.concurrent.atomic.AtomicBoolean(false),
            @Volatile var connection: HttpURLConnection? = null,
            @Volatile var outputStream: OutputStream? = null,
            @Volatile var targetUri: Uri? = null,
            @Volatile var targetFile: File? = null,
            @Volatile var onCancelUiCallback: (() -> Unit)? = null
        )

        val activeDownloadControls = ConcurrentHashMap<String, ActiveDownloadControl>()

        fun cancelActiveDownload(context: Context, downloadUrl: String?, notifId: Int = -1): Boolean {
            var matched = false
            val norm = if (!downloadUrl.isNullOrBlank()) normalizeUrl(downloadUrl) else ""
            val targets = ArrayList<ActiveDownloadControl>()
            if (norm.isNotBlank()) {
                activeDownloadControls[norm]?.let { targets.add(it) }
            }
            if (targets.isEmpty() && notifId > 0) {
                for (ctrl in activeDownloadControls.values) {
                    if (ctrl.notifId == notifId) {
                        targets.add(ctrl)
                    }
                }
            }
            if (targets.isEmpty() && norm.isBlank() && notifId <= 0) {
                targets.addAll(activeDownloadControls.values)
            }
            for (ctrl in targets) {
                matched = true
                ctrl.cancelled.set(true)
                try { ctrl.outputStream?.close() } catch (_: Throwable) {}
                val connToAbort = ctrl.connection
                ctrl.connection = null
                if (connToAbort != null) {
                    Thread {
                        try { connToAbort.disconnect() } catch (_: Throwable) {}
                    }.start()
                }
                ctrl.targetFile?.let { f ->
                    try { if (f.exists()) f.delete() } catch (_: Throwable) {}
                }
                ctrl.targetUri?.let { uri ->
                    if (uri.scheme == "file") {
                        try { uri.path?.let { p -> File(p).delete() } } catch (_: Throwable) {}
                    } else {
                        try { context.contentResolver.delete(uri, null, null) } catch (_: Throwable) {}
                    }
                }
                NotificationHelper.cancelNotification(context, ctrl.notifId)
                inFlightDownloads.remove(ctrl.normalizedUrl)
                try { ctrl.onCancelUiCallback?.invoke() } catch (_: Throwable) {}
            }
            if (notifId > 0) {
                NotificationHelper.cancelNotification(context, notifId)
            }
            return matched
        }

        private val networkLogLock = Any()
        private const val NETWORK_LOG_FILE = "network_log.txt"

        data class ServerEndpoint(
            val role: String,
            val baseUrl: String,
            val apiKey: String
        )

        fun normalizeBaseServerUrl(rawUrl: String?): String {
            val trimmed = rawUrl?.trim()?.replace(Regex("/+$"), "") ?: ""
            if (trimmed.isBlank()) return ""
            return if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
                trimmed
            } else {
                "https://$trimmed"
            }
        }

        fun getStickyActiveRole(context: Context): String {
            // Single direct backend mode: always use the single configured backend URL.
            return "primary"
        }

        fun setStickyActiveRole(context: Context, role: String) {
            try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                prefs.edit().apply {
                    this.putString(PREF_ACTIVE_SERVER, "primary")
                    this.putLong(PREF_ACTIVE_SERVER_AT, 0L)
                    this.apply()
                }
                android.os.Handler(android.os.Looper.getMainLooper()).post {
                    try {
                        FloatingBubbleService.instance?.refreshActiveServerUI()
                    } catch (_: Throwable) {}
                }
            } catch (_: Throwable) {}
        }

        fun buildCandidateServers(
            context: Context,
            primaryOverride: String? = null,
            primaryKeyOverride: String? = null,
            backupOverride: String? = null,
            backupKeyOverride: String? = null,
            backupApiKeyOverride: String? = null,
            autoSwitchOverride: Boolean? = null
        ): List<ServerEndpoint> {
            // Single direct backend mode: ignore legacy gateway_url, backup_backend_url, and autoSwitch.
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val savedBackend = prefs.getString("backend_url", "") ?: ""
            val rawPrimary = if (primaryOverride != null) primaryOverride else savedBackend
            val rawPrimaryKey = if (primaryKeyOverride != null) primaryKeyOverride else (prefs.getString("api_key", "") ?: "")
            val primaryNorm = normalizeBaseServerUrl(rawPrimary)
            return if (primaryNorm.isNotBlank()) {
                listOf(ServerEndpoint("primary", primaryNorm, rawPrimaryKey.trim()))
            } else {
                emptyList()
            }
        }

        data class NetworkSnapshot(
            val isConnected: Boolean,
            val isMobileData: Boolean,
            val isMetered: Boolean,
            val isValidated: Boolean,
            val isRoaming: Boolean,
            val transport: String
        )

        fun detectNetworkSnapshot(context: Context?): NetworkSnapshot {
            if (context == null) {
                return NetworkSnapshot(
                    isConnected = true,
                    isMobileData = false,
                    isMetered = false,
                    isValidated = false,
                    isRoaming = false,
                    transport = "unknown"
                )
            }
            return try {
                val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                    ?: return NetworkSnapshot(true, false, false, false, false, "unknown")
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    val network = cm.activeNetwork
                        ?: return NetworkSnapshot(false, false, false, false, false, "unknown")
                    val caps = cm.getNetworkCapabilities(network)
                        ?: return NetworkSnapshot(false, false, false, false, false, "unknown")
                    val hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    val isValidated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                    val isMetered = !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
                    val isRoaming = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_ROAMING)
                    } else {
                        false
                    }
                    var isMobile = false
                    val transport = when {
                        caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                        caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                        caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> {
                            isMobile = true
                            "cellular"
                        }
                        else -> "unknown"
                    }
                    NetworkSnapshot(
                        isConnected = hasInternet,
                        isMobileData = isMobile,
                        isMetered = isMetered,
                        isValidated = isValidated,
                        isRoaming = isRoaming,
                        transport = transport
                    )
                } else {
                    @Suppress("DEPRECATION")
                    val info = cm.activeNetworkInfo
                    if (info != null && info.isConnected) {
                        @Suppress("DEPRECATION")
                        val isMobile = info.type == ConnectivityManager.TYPE_MOBILE
                        @Suppress("DEPRECATION")
                        val transport = when (info.type) {
                            ConnectivityManager.TYPE_WIFI -> "wifi"
                            ConnectivityManager.TYPE_ETHERNET -> "ethernet"
                            ConnectivityManager.TYPE_MOBILE -> "cellular"
                            else -> "unknown"
                        }
                        @Suppress("DEPRECATION")
                        NetworkSnapshot(
                            isConnected = true,
                            isMobileData = isMobile,
                            isMetered = isMobile,
                            isValidated = true,
                            isRoaming = info.isRoaming,
                            transport = transport
                        )
                    } else {
                        NetworkSnapshot(false, false, false, false, false, "unknown")
                    }
                }
            } catch (_: Throwable) {
                NetworkSnapshot(true, false, false, false, false, "unknown")
            }
        }

        fun computeBackoffDelayMs(attempt: Int, baseMs: Long = 1500L, maxMs: Long = 8000L): Long {
            val exp = minOf(maxMs.toDouble(), baseMs.toDouble() * Math.pow(1.6, (attempt - 1).coerceAtLeast(0).toDouble()))
            val jitterSpan = exp * 0.25
            val jitterOffset = (Math.random() * 2.0 - 1.0) * jitterSpan
            return Math.max(250L, Math.round(exp + jitterOffset))
        }

        fun hasInternetConnection(context: Context?): Boolean {
            return detectNetworkSnapshot(context).isConnected
        }

        fun extractJsonErrorDetail(raw: String?): String {
            if (raw.isNullOrBlank()) return ""
            val trimmed = raw.trim()
            try {
                if (trimmed.startsWith("{")) {
                    val json = JSONObject(trimmed)
                    if (json.has("detail")) {
                        val d = json.optString("detail", "").trim()
                        if (d.isNotBlank()) return d.replace("\n", " ").take(120)
                    }
                    if (json.has("error")) {
                        val e = json.optString("error", "").trim()
                        if (e.isNotBlank()) return e.replace("\n", " ").take(120)
                    }
                }
            } catch (_: Throwable) {}
            return trimmed.replace("\n", " ").trim().take(120)
        }

        private fun sanitizeSecretText(raw: String): String {
            var text = raw
            text = text.replace(Regex("((?:https?://))[^/\\s:@]+:[^/\\s@]+@", RegexOption.IGNORE_CASE), "$1[redacted]@")
            text = text.replace(Regex("\\b(bearer\\s+)[A-Za-z0-9._~+/=-]{4,}", RegexOption.IGNORE_CASE), "$1[redacted]")
            text = text.replace(Regex("\\b(basic\\s+)[A-Za-z0-9+/=]{4,}", RegexOption.IGNORE_CASE), "$1[redacted]")
            text = text.replace(
                Regex("([\"']?(?:x-api-key|api[_-]?key|admin[_-]?key|authorization|password|passwd|secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|token|cookie|set-cookie|session(?:id)?)[\"']?\\s*[:=]\\s*[\"']?)([^\"',\\s;&}\\]]+)", RegexOption.IGNORE_CASE),
                "$1[redacted]"
            )
            text = text.replace(
                Regex("([?&](?:api[_-]?key|key|token|access[_-]?token|password|secret|sig|signature|auth)=)[^&#\\s]+", RegexOption.IGNORE_CASE),
                "$1[redacted]"
            )
            return text
        }

        private fun sanitizeBaseUrlForLog(fullUrl: String): String {
            return try {
                val parsed = Uri.parse(fullUrl)
                val scheme = parsed.scheme?.lowercase(Locale.US)?.takeIf { it.isNotBlank() } ?: return ""
                val host = parsed.host?.takeIf { it.isNotBlank() } ?: return ""
                val port = parsed.port
                if (port > 0 && !((scheme == "https" && port == 443) || (scheme == "http" && port == 80))) {
                    "$scheme://$host:$port"
                } else {
                    "$scheme://$host"
                }
            } catch (_: Throwable) {
                ""
            }
        }

        private fun sanitizeResponseBodyForLog(rawBody: String?, contentType: String?): String {
            if (rawBody.isNullOrBlank()) return ""
            val trimmed = rawBody.trim()
            val ctLower = contentType?.lowercase(Locale.US) ?: ""
            val looksHtml = ctLower.contains("text/html") ||
                Regex("^\\s*<!doctype\\s+html|^\\s*<html[\\s>]", RegexOption.IGNORE_CASE).containsMatchIn(trimmed) ||
                Regex("<(body|head|script|style|div|pre)\\b", RegexOption.IGNORE_CASE).containsMatchIn(trimmed)
            val working = if (looksHtml) {
                val preText = Regex("<pre[^>]*>([\\s\\S]*?)</pre>", RegexOption.IGNORE_CASE)
                    .find(trimmed)?.groupValues?.getOrNull(1)
                    ?.replace(Regex("<[^>]+>"), " ")?.replace(Regex("\\s+"), " ")?.trim() ?: ""
                val titleText = Regex("<title[^>]*>([\\s\\S]*?)</title>", RegexOption.IGNORE_CASE)
                    .find(trimmed)?.groupValues?.getOrNull(1)
                    ?.replace(Regex("<[^>]+>"), " ")?.replace(Regex("\\s+"), " ")?.trim() ?: ""
                when {
                    preText.isNotBlank() && Regex("cannot (get|post|put|delete|patch)", RegexOption.IGNORE_CASE).containsMatchIn(preText) -> preText
                    preText.isNotBlank() -> "[HTML] $preText"
                    titleText.isNotBlank() -> "[HTML: $titleText]"
                    else -> return "[HTML response omitted]"
                }
            } else {
                try {
                    val obj = JSONObject(trimmed)
                    val parts = mutableListOf<String>()
                    for (k in listOf("error", "detail", "message", "code", "reason", "source")) {
                        val v = obj.optString(k, "").trim()
                        if (v.isNotBlank()) parts.add("$k: $v")
                    }
                    if (parts.isNotEmpty()) parts.joinToString("; ") else trimmed
                } catch (_: Throwable) {
                    trimmed
                }
            }
            val cleaned = sanitizeSecretText(working)
                .replace(Regex("[\\r\\n\\t]+"), " ")
                .replace("|", "/")
                .replace(";", ",")
                .replace(Regex("\\s+"), " ")
                .trim()
            return if (cleaned.length > 220) cleaned.take(217) + "..." else cleaned
        }

        private fun inferFailureSource(
            errorCategory: String,
            statusCode: Int,
            pathOnly: String,
            detailText: String,
            bodySnippet: String,
            contentType: String?
        ): String {
            val cat = errorCategory.uppercase(Locale.US)
            if (cat == "OK") return "unknown"
            if (cat in listOf("OFFLINE", "DNS_FAILURE", "CONNECT_TIMEOUT", "CONNECTION_RESET", "SSL_ERROR", "STREAM_INTERRUPTED")) {
                return "network connection"
            }
            val combined = "$detailText $bodySnippet".trim()
            val ep = pathOnly.lowercase(Locale.US)
            val isHealth = ep.endsWith("/health")
            val isMedia = ep.endsWith("/info") || ep.endsWith("/download")
            val isHtml = (contentType?.lowercase(Locale.US)?.contains("text/html") == true) || bodySnippet.startsWith("[HTML")
            val routeMiss = Regex("cannot (get|post|put|delete|patch)|route not found|endpoint not found|no route|unknown endpoint", RegexOption.IGNORE_CASE).containsMatchIn(combined)
            val authCue = Regex("api key|x-api-key|unauthorized|invalid key|missing key|forbidden|admin key|authentication|auth required|access denied", RegexOption.IGNORE_CASE).containsMatchIn(combined)
            val platformCue = Regex("yt-dlp|ytdlp|youtube|youtu\\.be|tiktok|instagram|facebook|fb\\.watch|twitter|x\\.com|reddit|vimeo|private|unavailable|deleted|removed|age[- ]?restrict|geo[- ]?block|copyright|blocked|sign in|login required|cookies? required|bot|captcha|unsupported url|no video formats|format not available|requested format|video not found|media not found|members[- ]only|live event", RegexOption.IGNORE_CASE).containsMatchIn(combined)

            if (statusCode in listOf(401, 502, 503, 504) || cat == "SERVER_SLEEPING") return "OmniDrop backend"
            if (statusCode > 0) {
                if (isHealth || routeMiss || (statusCode == 404 && isHtml)) return "OmniDrop backend"
                if (statusCode == 403 && authCue) return "OmniDrop backend"
                if (isMedia && platformCue) return "external video platform"
                if (statusCode == 429 && isMedia && Regex("rate[- ]?limit|too many requests|slow down", RegexOption.IGNORE_CASE).containsMatchIn(combined)) {
                    return if (Regex("backend|server|quota|ip", RegexOption.IGNORE_CASE).containsMatchIn(combined)) "OmniDrop backend" else "external video platform"
                }
                if (statusCode == 404 && isMedia && !isHtml && combined.isBlank()) return "unknown"
                if (statusCode >= 400) return "OmniDrop backend"
            }
            if (cat == "READ_TIMEOUT" || cat == "HTTP_SERVER_ERROR") return "OmniDrop backend"
            return if (platformCue) "external video platform" else "unknown"
        }

        private fun formatFriendlyHttpMessage(
            statusCode: Int,
            pathOnly: String,
            detail: String,
            bodySnippet: String,
            contentType: String?
        ): String {
            val cleanDetail = sanitizeSecretText(detail).replace(Regex("[\\r\\n]+"), " ").trim().take(160)
            val detailText = if (cleanDetail.isNotBlank() && cleanDetail != statusCode.toString() && !cleanDetail.equals("HTTP $statusCode", ignoreCase = true)) {
                cleanDetail
            } else {
                ""
            }
            val ep = pathOnly.lowercase(Locale.US)
            val isHealth = ep.endsWith("/health")
            val isMedia = ep.endsWith("/info") || ep.endsWith("/download")
            val isHtml = (contentType?.lowercase(Locale.US)?.contains("text/html") == true) || bodySnippet.startsWith("[HTML")
            val routeMiss = Regex("cannot (get|post|put|delete|patch)|route not found|endpoint not found|no route|unknown endpoint", RegexOption.IGNORE_CASE).containsMatchIn("$detailText $bodySnippet")
            val source = inferFailureSource(if (statusCode in listOf(502, 503, 504)) "SERVER_SLEEPING" else if (statusCode >= 500) "HTTP_SERVER_ERROR" else "HTTP_CLIENT_ERROR", statusCode, pathOnly, detailText, bodySnippet, contentType)

            return when (statusCode) {
                400 -> if (detailText.isNotBlank()) "Invalid request (HTTP 400): $detailText" else "Invalid request or unsupported video link (HTTP 400)."
                401 -> if (detailText.isNotBlank()) "Authentication required (HTTP 401): $detailText" else "Backend rejected the request (HTTP 401). An API key or valid authorization is required."
                403 -> if (source == "OmniDrop backend") {
                    if (detailText.isNotBlank()) "Backend denied access (HTTP 403): $detailText" else "Backend denied access (HTTP 403). Check your server access settings or API key."
                } else {
                    if (detailText.isNotBlank()) "Video is private or restricted (HTTP 403): $detailText" else "Video is private, age-restricted, or blocked by the platform (HTTP 403)."
                }
                404 -> when {
                    isHealth || routeMiss || isHtml -> if (detailText.isNotBlank() && !detailText.startsWith("[HTML")) {
                        "Backend endpoint not found (HTTP 404): $detailText. Check your Backend URL."
                    } else {
                        "Backend endpoint $pathOnly was not found (HTTP 404). Check your Backend URL and confirm the server is deployed properly."
                    }
                    source == "external video platform" && detailText.isNotBlank() -> "Video not found or unavailable (HTTP 404): $detailText"
                    source == "external video platform" -> "Video not found or was deleted on the source platform (HTTP 404)."
                    isMedia && detailText.isNotBlank() -> "Not found (HTTP 404): $detailText"
                    isMedia -> "Endpoint or video not found (HTTP 404) at $pathOnly. Check your Backend URL or verify the video link still exists."
                    detailText.isNotBlank() -> "Not found (HTTP 404): $detailText"
                    else -> "Requested backend endpoint was not found (HTTP 404). Check your Backend URL."
                }
                429 -> if (source == "external video platform") {
                    if (detailText.isNotBlank()) "Platform rate limit reached (HTTP 429): $detailText" else "The video platform is temporarily rate limiting requests (HTTP 429). Wait a bit and try again."
                } else {
                    if (detailText.isNotBlank()) "Too many requests (HTTP 429): $detailText" else "Too many requests sent to the server (HTTP 429). Wait a moment and try again."
                }
                500 -> if (detailText.isNotBlank()) "Server error (HTTP 500): $detailText" else "OmniDrop backend hit an internal error while processing this request (HTTP 500)."
                502, 503, 504 -> if (detailText.isNotBlank() && !Regex("^(bad gateway|service unavailable|gateway timeout)$", RegexOption.IGNORE_CASE).containsMatchIn(detailText)) {
                    "Server is starting up or temporarily unavailable (HTTP $statusCode): $detailText"
                } else {
                    "Server is starting up or temporarily unavailable (HTTP $statusCode). Wait a moment and retry."
                }
                in listOf(301, 302, 303, 307, 308) -> "Redirect $statusCode"
                else -> if (detailText.isNotBlank()) "Server returned HTTP $statusCode: $detailText" else "Request failed with HTTP $statusCode."
            }
        }

        fun logNetworkEvent(
            context: Context?,
            method: String,
            fullUrl: String,
            statusCode: Int,
            elapsedMs: Long,
            errorText: String?,
            serverRole: String = "",
            transport: String = "",
            connectMs: Long = 0L,
            ttfbMs: Long = 0L,
            retryCount: Int = 0,
            failoverUsed: Boolean = false,
            errorCategory: String = "",
            serverState: String = "",
            reachedBackend: Boolean? = null,
            failureSource: String = "",
            responseBody: String? = null,
            contentType: String? = null
        ) {
            if (context == null) return
            try {
                val uriParsed = try { Uri.parse(fullUrl) } catch (_: Throwable) { null }
                val pathOnly = uriParsed?.path?.takeIf { it.isNotBlank() } ?: "/"
                val hostOnly = uriParsed?.host?.takeIf { it.isNotBlank() } ?: ""
                val safeBaseUrl = sanitizeBaseUrlForLog(fullUrl)
                val timeStr = SimpleDateFormat("HH:mm:ss", Locale.US).format(Date())
                val statusStr = if (statusCode > 0) statusCode.toString() else "ERR"
                val detailStr = if (!errorText.isNullOrBlank()) {
                    sanitizeSecretText(errorText).replace("\n", " ").replace("|", "/").trim().take(160)
                } else {
                    "OK"
                }
                val serverTag = if (serverRole.isNotBlank() && hostOnly.isNotBlank()) {
                    "$serverRole:$hostOnly"
                } else if (serverRole.isNotBlank()) {
                    serverRole
                } else {
                    hostOnly.ifBlank { "server" }
                }
                val netTag = transport.ifBlank { "unknown" }
                val catTag = errorCategory.ifBlank { if (statusCode in 200..299) "ok" else "unknown" }
                val stateTag = serverState.ifBlank { "unknown" }
                val foTag = if (failoverUsed) "FO" else "-"
                val reached = reachedBackend ?: (statusCode > 0)
                val safeBody = sanitizeResponseBodyForLog(responseBody, contentType)
                val resolvedSource = failureSource.ifBlank {
                    inferFailureSource(catTag, statusCode, pathOnly, if (detailStr == "OK") "" else detailStr, safeBody, contentType)
                }
                val extras = mutableListOf<String>()
                if (safeBaseUrl.isNotBlank()) extras.add("url=$safeBaseUrl")
                extras.add("reached=${if (reached) "yes" else "no"}")
                if (resolvedSource.isNotBlank() && resolvedSource != "unknown") extras.add("source=$resolvedSource")
                if (safeBody.isNotBlank()) extras.add("body=$safeBody")
                if (detailStr != "OK") extras.add("msg=${detailStr.replace(";", ",")}")
                val extraSuffix = if (extras.isNotEmpty()) " | ${extras.joinToString(" ; ")}" else ""
                val entry = "$timeStr | $serverTag | $method $pathOnly | $netTag | $statusStr | c:${connectMs}ms ttfb:${ttfbMs}ms tot:${elapsedMs}ms | r:$retryCount $foTag | $catTag | $stateTag | ${detailStr.take(80)}$extraSuffix"
                synchronized(networkLogLock) {
                    val file = File(context.filesDir, NETWORK_LOG_FILE)
                    val lines = if (file.exists()) {
                        file.readLines(Charsets.UTF_8).filter { it.isNotBlank() }.toMutableList()
                    } else {
                        mutableListOf()
                    }
                    lines.add(entry)
                    val trimmed = if (lines.size > 40) lines.takeLast(40) else lines
                    file.writeText(trimmed.joinToString("\n") + "\n", Charsets.UTF_8)
                }
            } catch (_: Throwable) {}
        }

        fun httpRequest(
            context: Context?,
            method: String,
            url: String,
            headers: Map<String, String> = emptyMap(),
            body: String? = null,
            connectTimeoutMs: Int = 30000,
            readTimeoutMs: Int = 180000,
            streamBody: Boolean = false,
            followRedirects: Boolean = true,
            serverRole: String = "",
            retryCount: Int = 0,
            failoverUsed: Boolean = false,
            connectionRefCallback: ((HttpURLConnection) -> Unit)? = null
        ): HttpResponseData {
            val startMs = System.currentTimeMillis()
            val netSnap = detectNetworkSnapshot(context)
            var conn: HttpURLConnection? = null
            var connectDurationMs = 0L
            var ttfbMs = 0L
            var currentUrl = url
            var currentMethod = method
            var currentBody = body
            val maxRedirects = 5

            try {
                var redirectCount = 0
                var code = 0
                while (true) {
                    val parsedUrl = URL(currentUrl)
                    val currentScheme = parsedUrl.protocol.lowercase(Locale.US)
                    val attemptConnectStart = System.currentTimeMillis()
                    conn = (parsedUrl.openConnection() as HttpURLConnection).apply {
                        this.requestMethod = currentMethod
                        this.connectTimeout = connectTimeoutMs
                        this.readTimeout = readTimeoutMs
                        // Handle redirects manually so HTTPS->HTTP downgrades are blocked
                        this.instanceFollowRedirects = false
                        this.doInput = true
                        this.setRequestProperty("Connection", "keep-alive")
                        for ((k, v) in headers) {
                            // Never forward API keys across cross-origin redirects
                            if (redirectCount > 0 && k.equals("x-api-key", ignoreCase = true)) {
                                continue
                            }
                            this.setRequestProperty(k, v)
                        }
                        if (currentBody != null) {
                            this.doOutput = true
                            if (!headers.containsKey("Content-Type")) {
                                this.setRequestProperty("Content-Type", "application/json; charset=UTF-8")
                            }
                        }
                    }
                    connectionRefCallback?.invoke(conn)

                    // Establish socket/TLS connection separately to record connect latency
                    conn.connect()
                    connectDurationMs = System.currentTimeMillis() - attemptConnectStart

                    if (currentBody != null) {
                        conn.outputStream.use { os ->
                            os.write(currentBody.toByteArray(Charsets.UTF_8))
                            os.flush()
                        }
                    }

                    code = conn.responseCode
                    ttfbMs = System.currentTimeMillis() - startMs

                    if (followRedirects && code in listOf(301, 302, 303, 307, 308) && redirectCount < maxRedirects) {
                        val loc = conn.getHeaderField("Location")
                        if (!loc.isNullOrBlank()) {
                            val resolved = URL(parsedUrl, loc)
                            val nextScheme = resolved.protocol.lowercase(Locale.US)
                            // Prevent insecure HTTPS -> HTTP downgrade on redirect
                            if (currentScheme == "https" && nextScheme != "https") {
                                try { conn.disconnect() } catch (_: Throwable) {}
                                val elapsed = System.currentTimeMillis() - startMs
                                val msg = "Blocked insecure redirect from HTTPS to HTTP"
                                logNetworkEvent(
                                    context, currentMethod, currentUrl, code, elapsed, msg,
                                    serverRole = serverRole, transport = netSnap.transport,
                                    connectMs = connectDurationMs, ttfbMs = ttfbMs,
                                    retryCount = retryCount, failoverUsed = failoverUsed,
                                    errorCategory = "SSL_ERROR", serverState = "unknown"
                                )
                                return HttpResponseData(
                                    statusCode = code,
                                    contentType = null,
                                    elapsedMs = elapsed,
                                    errorDetail = msg,
                                    isConnectionError = true,
                                    friendlyError = msg,
                                    locationHeader = loc,
                                    connectDurationMs = connectDurationMs,
                                    ttfbMs = ttfbMs,
                                    errorCategory = "SSL_ERROR",
                                    activeTransport = netSnap.transport,
                                    serverState = "unknown",
                                    retryCount = retryCount,
                                    failoverUsed = failoverUsed
                                )
                            }
                            if (code == 303) {
                                currentMethod = "GET"
                                currentBody = null
                            }
                            try { conn.disconnect() } catch (_: Throwable) {}
                            currentUrl = resolved.toString()
                            redirectCount++
                            continue
                        }
                    }
                    break
                }

                val elapsed = System.currentTimeMillis() - startMs
                val cType: String? = conn?.contentType
                val cLen = if (conn == null) -1L else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    conn.contentLengthLong
                } else {
                    conn.contentLength.toLong()
                }
                val respHeaders = LinkedHashMap<String, String>()
                try {
                    val rawHeaders = conn?.headerFields
                    if (rawHeaders != null) {
                        for ((hk, hv) in rawHeaders) {
                            if (hk != null && hv != null && hv.isNotEmpty()) {
                                respHeaders[hk.lowercase(Locale.US)] = hv.joinToString(", ")
                            }
                        }
                    }
                } catch (_: Throwable) {}
                val location = conn?.getHeaderField("Location") ?: respHeaders["location"]

                if (code in 200..299 && conn != null) {
                    if (streamBody) {
                        logNetworkEvent(
                            context, currentMethod, currentUrl, code, elapsed, null,
                            serverRole = serverRole, transport = netSnap.transport,
                            connectMs = connectDurationMs, ttfbMs = ttfbMs,
                            retryCount = retryCount, failoverUsed = failoverUsed,
                            errorCategory = "ok", serverState = "awake"
                        )
                        return HttpResponseData(
                            statusCode = code,
                            contentType = cType,
                            contentLength = cLen,
                            headers = respHeaders,
                            inputStream = conn.inputStream,
                            connection = conn,
                            errorBody = null,
                            elapsedMs = elapsed,
                            bodyBytes = null,
                            errorDetail = null,
                            isTimeout = false,
                            isNoInternet = false,
                            isConnectionError = false,
                            friendlyError = "",
                            locationHeader = location,
                            connectDurationMs = connectDurationMs,
                            ttfbMs = ttfbMs,
                            isDnsFailure = false,
                            errorCategory = "ok",
                            activeTransport = netSnap.transport,
                            serverState = "awake",
                            retryCount = retryCount,
                            failoverUsed = failoverUsed
                        )
                    } else {
                        val bytes = conn.inputStream.use { it.readBytes() }
                        val finalElapsed = System.currentTimeMillis() - startMs
                        logNetworkEvent(
                            context, currentMethod, currentUrl, code, finalElapsed, null,
                            serverRole = serverRole, transport = netSnap.transport,
                            connectMs = connectDurationMs, ttfbMs = ttfbMs,
                            retryCount = retryCount, failoverUsed = failoverUsed,
                            errorCategory = "ok", serverState = "awake"
                        )
                        return HttpResponseData(
                            statusCode = code,
                            contentType = cType,
                            contentLength = cLen,
                            headers = respHeaders,
                            inputStream = null,
                            connection = null,
                            errorBody = null,
                            elapsedMs = finalElapsed,
                            bodyBytes = bytes,
                            errorDetail = null,
                            isTimeout = false,
                            isNoInternet = false,
                            isConnectionError = false,
                            friendlyError = "",
                            locationHeader = location,
                            connectDurationMs = connectDurationMs,
                            ttfbMs = ttfbMs,
                            isDnsFailure = false,
                            errorCategory = "ok",
                            activeTransport = netSnap.transport,
                            serverState = "awake",
                            retryCount = retryCount,
                            failoverUsed = failoverUsed
                        )
                    }
                } else {
                    val errBytes = try {
                        (conn?.errorStream ?: conn?.inputStream)?.use { it.readBytes() }
                    } catch (_: Throwable) {
                        null
                    }
                    try { conn?.disconnect() } catch (_: Throwable) {}
                    val rawErrText = errBytes?.toString(Charsets.UTF_8) ?: ""
                    val detail = extractJsonErrorDetail(rawErrText)
                    val safeBody = sanitizeResponseBodyForLog(rawErrText, cType)
                    val reqPathOnly = try { Uri.parse(currentUrl).path?.takeIf { it.isNotBlank() } ?: "/" } catch (_: Throwable) { "/" }
                    val isSleeping = code in listOf(502, 503, 504)
                    val errCategory = when {
                        isSleeping -> "SERVER_SLEEPING"
                        code >= 500 -> "HTTP_SERVER_ERROR"
                        else -> "HTTP_CLIENT_ERROR"
                    }
                    val serverState = if (isSleeping) "sleeping" else "awake"
                    val friendly = formatFriendlyHttpMessage(code, reqPathOnly, detail, safeBody, cType)
                    val source = inferFailureSource(errCategory, code, reqPathOnly, detail, safeBody, cType)
                    logNetworkEvent(
                        context, currentMethod, currentUrl, code, elapsed, friendly,
                        serverRole = serverRole, transport = netSnap.transport,
                        connectMs = connectDurationMs, ttfbMs = ttfbMs,
                        retryCount = retryCount, failoverUsed = failoverUsed,
                        errorCategory = errCategory, serverState = serverState,
                        reachedBackend = true, failureSource = source,
                        responseBody = rawErrText.ifBlank { null }, contentType = cType
                    )
                    return HttpResponseData(
                        statusCode = code,
                        contentType = cType,
                        contentLength = cLen,
                        headers = respHeaders,
                        inputStream = null,
                        connection = null,
                        errorBody = rawErrText.ifBlank { null },
                        elapsedMs = elapsed,
                        bodyBytes = errBytes,
                        errorDetail = detail.ifBlank { null },
                        isTimeout = false,
                        isNoInternet = false,
                        isConnectionError = false,
                        friendlyError = friendly,
                        locationHeader = location,
                        connectDurationMs = connectDurationMs,
                        ttfbMs = ttfbMs,
                        isDnsFailure = false,
                        errorCategory = errCategory,
                        activeTransport = netSnap.transport,
                        serverState = serverState,
                        retryCount = retryCount,
                        failoverUsed = failoverUsed
                    )
                }
            } catch (t: Throwable) {
                val elapsed = System.currentTimeMillis() - startMs
                try { conn?.disconnect() } catch (_: Throwable) {}
                val online = detectNetworkSnapshot(context).isConnected
                var isTimeout = false
                var isConnTimeout = false
                var isNoInternet = false
                var isConnErr = false
                var isDns = false
                var errCategory = "UNKNOWN"
                var serverState = "unknown"
                val friendly = when (t) {
                    is SocketTimeoutException -> {
                        isTimeout = true
                        val msgHasConnect = t.message?.contains("connect", ignoreCase = true) == true
                        isConnTimeout = msgHasConnect || (connectDurationMs == 0L && elapsed <= (connectTimeoutMs + 2500L))
                        errCategory = if (isConnTimeout) "CONNECT_TIMEOUT" else "READ_TIMEOUT"
                        serverState = "sleeping"
                        val timeoutSec = if (isConnTimeout) {
                            (connectTimeoutMs / 1000).coerceAtLeast(1)
                        } else {
                            (readTimeoutMs / 1000).coerceAtLeast(1)
                        }
                        if (isConnTimeout) {
                            "Connection timed out after ${timeoutSec}s"
                        } else {
                            "Server took too long to respond (${timeoutSec}s)"
                        }
                    }
                    is UnknownHostException -> {
                        if (!online) {
                            isNoInternet = true
                            errCategory = "OFFLINE"
                            "No internet"
                        } else {
                            isConnErr = true
                            isDns = true
                            errCategory = "DNS_FAILURE"
                            "DNS lookup failed (${(t.message ?: "host unresolved").take(50)})"
                        }
                    }
                    is SSLException -> {
                        isConnErr = true
                        errCategory = "SSL_ERROR"
                        "Secure connection failed (TLS/SSL)"
                    }
                    is ConnectException -> {
                        if (!online) {
                            isNoInternet = true
                            errCategory = "OFFLINE"
                            "No internet"
                        } else {
                            isConnErr = true
                            errCategory = "CONNECTION_RESET"
                            serverState = "sleeping"
                            "Connection refused (${(t.message ?: "unreachable").take(50)})"
                        }
                    }
                    is IOException -> {
                        if (!online) {
                            isNoInternet = true
                            errCategory = "OFFLINE"
                            "No internet"
                        } else {
                            isConnErr = true
                            errCategory = "CONNECTION_RESET"
                            "Connection error: ${(t.message ?: "I/O failed").take(60)}"
                        }
                    }
                    else -> {
                        if (!online) {
                            isNoInternet = true
                            errCategory = "OFFLINE"
                            "No internet"
                        } else {
                            errCategory = "UNKNOWN"
                            "Error: ${(t.message ?: t.javaClass.simpleName).take(70)}"
                        }
                    }
                }
                val failSource = if (errCategory == "READ_TIMEOUT") "OmniDrop backend" else "network connection"
                logNetworkEvent(
                    context, currentMethod, currentUrl, 0, elapsed, friendly,
                    serverRole = serverRole, transport = netSnap.transport,
                    connectMs = connectDurationMs, ttfbMs = ttfbMs,
                    retryCount = retryCount, failoverUsed = failoverUsed,
                    errorCategory = errCategory, serverState = serverState,
                    reachedBackend = false, failureSource = failSource
                )
                return HttpResponseData(
                    statusCode = 0,
                    contentType = null,
                    contentLength = -1L,
                    headers = emptyMap(),
                    inputStream = null,
                    connection = null,
                    errorBody = t.message,
                    elapsedMs = elapsed,
                    bodyBytes = null,
                    errorDetail = t.message,
                    isTimeout = isTimeout,
                    isConnectTimeout = isConnTimeout,
                    isNoInternet = isNoInternet,
                    isConnectionError = isConnErr,
                    friendlyError = friendly,
                    locationHeader = null,
                    connectDurationMs = connectDurationMs,
                    ttfbMs = ttfbMs,
                    isDnsFailure = isDns,
                    errorCategory = errCategory,
                    activeTransport = netSnap.transport,
                    serverState = serverState,
                    retryCount = retryCount,
                    failoverUsed = failoverUsed
                )
            }
        }

        private fun extractFirstUrlFromShareText(rawText: String): String {
            val trimmed = rawText.trim()
            val urlRegex = Regex("https?://[^\\s<>\"']+", RegexOption.IGNORE_CASE)
            val matches = urlRegex.findAll(trimmed)
                .map { it.value.trimEnd('.', ',', '!', '?', ';', ':', ')', ']', '}') }
                .filter { it.isNotBlank() }
                .toList()
            if (matches.isEmpty()) return trimmed
            val supportedDomains = listOf(
                "tiktok.com", "vt.tiktok.com", "youtube.com", "youtu.be",
                "instagram.com", "facebook.com", "fb.watch"
            )
            val preferred = matches.firstOrNull { candidate ->
                val host = try { Uri.parse(candidate).host?.lowercase(Locale.US) ?: "" } catch (_: Exception) { "" }
                supportedDomains.any { d -> host == d || host.endsWith(".$d") }
            }
            return preferred ?: matches.first()
        }

        fun normalizeUrl(rawUrl: String): String {
            val trimmed = extractFirstUrlFromShareText(rawUrl)
            try {
                val uri = Uri.parse(trimmed)
                val host = uri.host?.lowercase() ?: return trimmed
                val scheme = if (uri.scheme.isNullOrBlank()) "https" else uri.scheme

                if (host.contains("youtube.com")) {
                    val path = uri.path ?: ""
                    if (path.contains("/watch")) {
                        val v = uri.getQueryParameter("v")
                        return if (!v.isNullOrBlank()) "$scheme://$host$path?v=$v" else "$scheme://$host$path"
                    }
                    return "$scheme://$host${path.trimEnd('/')}"
                }
                if (host == "youtu.be") {
                    val path = (uri.path ?: "").trimEnd('/')
                    return "$scheme://$host$path"
                }
                if (host.contains("tiktok.com")) {
                    val path = (uri.path ?: "").trimEnd('/')
                    return "$scheme://$host$path"
                }
                if (host.contains("instagram.com")) {
                    val path = (uri.path ?: "").trimEnd('/')
                    return "$scheme://$host$path"
                }
                if (host.contains("facebook.com") || host.contains("fb.watch")) {
                    val path = uri.path ?: ""
                    if (path.contains("/watch")) {
                        val v = uri.getQueryParameter("v")
                        if (!v.isNullOrBlank()) {
                            return "$scheme://$host$path?v=$v"
                        }
                    }
                    return "$scheme://$host${path.trimEnd('/')}"
                }
                return trimmed
            } catch (_: Exception) {
                return trimmed
            }
        }

        fun detectPlatformName(url: String): String {
            val lower = url.lowercase()
            return when {
                lower.contains("tiktok") -> "TikTok"
                lower.contains("youtube") || lower.contains("youtu.be") -> "YouTube"
                lower.contains("instagram") -> "Instagram"
                lower.contains("facebook") || lower.contains("fb.watch") -> "Facebook"
                else -> "Other"
            }
        }

        fun cleanPlatformName(rawPlatform: String?, fallbackUrl: String): String {
            val p = rawPlatform?.trim()?.lowercase() ?: ""
            return when {
                p.contains("tiktok") -> "TikTok"
                p.contains("youtube") || p.contains("youtu") -> "YouTube"
                p.contains("instagram") -> "Instagram"
                p.contains("facebook") || p.contains("fb") -> "Facebook"
                p.isNotBlank() && p != "video" && p != "other" -> {
                    rawPlatform!!.trim().replaceFirstChar { if (it.isLowerCase()) it.titlecase() else it.toString() }
                }
                else -> {
                    val guessed = detectPlatformName(fallbackUrl)
                    if (guessed != "Other") guessed else "Other"
                }
            }
        }

        fun isOnMobileData(context: Context): Boolean {
            try {
                val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return false
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    val network = cm.activeNetwork ?: return false
                    val caps = cm.getNetworkCapabilities(network) ?: return false
                    if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                        caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
                    ) {
                        return false
                    }
                    if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)) {
                        return false
                    }
                    return caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                } else {
                    @Suppress("DEPRECATION")
                    val info = cm.activeNetworkInfo ?: return false
                    @Suppress("DEPRECATION")
                    return info.type == ConnectivityManager.TYPE_MOBILE
                }
            } catch (_: Throwable) {
                return false
            }
        }

        fun resolveEffectiveQuality(context: Context, requestedQuality: String): String {
            return try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val dataSaver = prefs.getBoolean("data_saver", false)
                val q = requestedQuality.lowercase(Locale.US)
                if (dataSaver && isOnMobileData(context) && (q == "best" || q == "1080p")) {
                    "720p"
                } else {
                    requestedQuality
                }
            } catch (_: Throwable) {
                requestedQuality
            }
        }

        fun buildStyledFileName(context: Context, cleanTitle: String, cleanPlatform: String, ext: String): String {
            val style = try {
                context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .getString("file_name_style", "title_platform") ?: "title_platform"
            } catch (_: Throwable) {
                "title_platform"
            }
            return when (style) {
                "platform_title_date" -> {
                    val dateOnly = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
                    "$cleanPlatform - $cleanTitle - $dateOnly$ext"
                }
                "title_only" -> "$cleanTitle$ext"
                else -> "$cleanTitle [$cleanPlatform]$ext"
            }
        }

        fun saveVideoMetadata(context: Context, fileName: String, entry: JSONObject) {
            try {
                val prefs = context.getSharedPreferences(PREFS_METADATA_NAME, Context.MODE_PRIVATE)
                val jsonStr = prefs.getString(PREF_METADATA_MAP, "{}") ?: "{}"
                val root = JSONObject(jsonStr)

                // Evict if exceeding 500 items
                if (root.length() >= 500) {
                    val keys = root.keys()
                    if (keys.hasNext()) {
                        root.remove(keys.next())
                    }
                }

                root.put(fileName, entry)
                prefs.edit().apply {
                    this.putString(PREF_METADATA_MAP, root.toString())
                    this.apply()
                }
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }

        fun getMetadataForFileName(context: Context, fileName: String): JSONObject? {
            try {
                val prefs = context.getSharedPreferences(PREFS_METADATA_NAME, Context.MODE_PRIVATE)
                val jsonStr = prefs.getString(PREF_METADATA_MAP, "{}") ?: "{}"
                val root = JSONObject(jsonStr)
                if (root.has(fileName)) {
                    return root.getJSONObject(fileName)
                }
            } catch (_: Exception) {}
            return null
        }

        fun getAllMetadata(context: Context): JSONObject {
            try {
                val prefs = context.getSharedPreferences(PREFS_METADATA_NAME, Context.MODE_PRIVATE)
                val jsonStr = prefs.getString(PREF_METADATA_MAP, "{}") ?: "{}"
                return JSONObject(jsonStr)
            } catch (_: Exception) {
                return JSONObject()
            }
        }

        const val PRIVATE_VIDEOS_DIR_NAME = "omnidrop_videos"
        const val PRIVATE_VIDEO_THUMBS_DIR_NAME = "video_thumbs"

        fun getPrivateVideosDir(context: Context): File {
            val dir = File(context.filesDir, PRIVATE_VIDEOS_DIR_NAME)
            if (!dir.exists()) {
                dir.mkdirs()
            }
            return dir
        }

        fun createUniquePrivateVideoFile(context: Context, desiredFileName: String): File {
            val dir = getPrivateVideosDir(context)
            val cleanBaseName = desiredFileName
                .replace("[\\\\/:*?\"<>|\\r\\n]".toRegex(), "_")
                .trim()
                .ifBlank { "OmniDrop_Video_${System.currentTimeMillis()}.mp4" }
            var candidate = File(dir, cleanBaseName)
            if (!candidate.exists()) {
                return candidate
            }
            val dotIdx = cleanBaseName.lastIndexOf('.')
            val stem = if (dotIdx > 0) cleanBaseName.substring(0, dotIdx) else cleanBaseName
            val ext = if (dotIdx > 0) cleanBaseName.substring(dotIdx) else ".mp4"
            var counter = 1
            while (candidate.exists()) {
                candidate = File(dir, "${stem}_$counter$ext")
                counter++
            }
            return candidate
        }

        fun resolvePrivateVideoFile(context: Context, uriStr: String): File? {
            if (uriStr.isBlank()) return null
            return try {
                val uri = Uri.parse(uriStr)
                if (uri.scheme != "file") return null
                val path = uri.path ?: return null
                val baseDir = getPrivateVideosDir(context).canonicalFile
                val target = File(path).canonicalFile
                val basePath = baseDir.path.trimEnd(File.separatorChar) + File.separatorChar
                if (target.path.startsWith(basePath)) target else null
            } catch (_: Throwable) {
                null
            }
        }

        fun removeMetadataForFile(context: Context, fileName: String, uriStr: String) {
            try {
                val prefs = context.getSharedPreferences(PREFS_METADATA_NAME, Context.MODE_PRIVATE)
                val jsonStr = prefs.getString(PREF_METADATA_MAP, "{}") ?: "{}"
                val root = JSONObject(jsonStr)
                val keysToRemove = mutableListOf<String>()
                if (fileName.isNotBlank() && root.has(fileName)) {
                    keysToRemove.add(fileName)
                }
                val keys = root.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    val obj = root.optJSONObject(k)
                    if (obj != null && uriStr.isNotBlank() && obj.optString("fileUri") == uriStr) {
                        keysToRemove.add(k)
                    }
                }
                if (keysToRemove.isNotEmpty()) {
                    for (k in keysToRemove) {
                        root.remove(k)
                    }
                    prefs.edit().apply {
                        this.putString(PREF_METADATA_MAP, root.toString())
                        this.apply()
                    }
                }
            } catch (_: Exception) {}
            try {
                if (fileName.isNotBlank()) {
                    val thumbDir = File(context.cacheDir, PRIVATE_VIDEO_THUMBS_DIR_NAME)
                    if (thumbDir.exists()) {
                        thumbDir.listFiles()?.forEach { tf ->
                            if (tf.name.startsWith("${fileName}_")) {
                                try { tf.delete() } catch (_: Throwable) {}
                            }
                        }
                    }
                }
            } catch (_: Throwable) {}
        }

        fun isValidImageBytes(bytes: ByteArray?): Boolean {
            if (bytes == null || bytes.size < 16) return false
            return try {
                val opts = BitmapFactory.Options().apply {
                    this.inJustDecodeBounds = true
                }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
                opts.outWidth > 0 && opts.outHeight > 0
            } catch (_: Throwable) {
                false
            }
        }

        fun isValidDataImageUri(raw: String?): Boolean {
            if (raw.isNullOrBlank()) return false
            val trimmed = raw.trim()
            if (!trimmed.startsWith("data:image/", ignoreCase = true)) return false
            val commaIdx = trimmed.indexOf(',')
            if (commaIdx <= 0 || commaIdx >= trimmed.length - 8) return false
            val header = trimmed.substring(0, commaIdx).lowercase(Locale.US)
            if (!header.contains(";base64")) return false
            val b64 = trimmed.substring(commaIdx + 1).trim()
            return try {
                val decoded = Base64.decode(b64, Base64.DEFAULT)
                isValidImageBytes(decoded)
            } catch (_: Throwable) {
                false
            }
        }

        fun sanitizeRemoteThumbnailUrl(raw: String?): String {
            if (raw.isNullOrBlank()) return ""
            val trimmed = raw.trim()
            val lower = trimmed.lowercase(Locale.US)
            if (lower == "null" || lower == "undefined" || lower == "none") return ""
            if (isValidDataImageUri(trimmed)) return trimmed
            return try {
                val uri = Uri.parse(trimmed)
                val scheme = uri.scheme?.lowercase(Locale.US) ?: ""
                if ((scheme == "https" || scheme == "http") && !uri.host.isNullOrBlank()) {
                    trimmed
                } else {
                    ""
                }
            } catch (_: Throwable) {
                ""
            }
        }

        private fun writeCacheBytesAtomic(cacheFile: File, bytes: ByteArray) {
            try {
                cacheFile.parentFile?.let { if (!it.exists()) it.mkdirs() }
                val tmp = File(cacheFile.parentFile, "${cacheFile.name}.tmp")
                tmp.writeBytes(bytes)
                if (!tmp.renameTo(cacheFile)) {
                    tmp.copyTo(cacheFile, overwrite = true)
                    tmp.delete()
                }
            } catch (_: Throwable) {}
        }

        fun extractPhotoThumbnailBase64(context: Context, uriStr: String): String {
            if (uriStr.isBlank()) return ""
            val thumbDir = File(context.cacheDir, PRIVATE_VIDEO_THUMBS_DIR_NAME)
            if (!thumbDir.exists()) thumbDir.mkdirs()
            val safeKey = "photo_${uriStr.hashCode().toUInt().toString(16)}.jpg"
            val cacheFile = File(thumbDir, safeKey)

            if (cacheFile.exists() && cacheFile.length() > 0L) {
                try {
                    val cachedBytes = cacheFile.readBytes()
                    if (isValidImageBytes(cachedBytes)) {
                        return "data:image/jpeg;base64," + Base64.encodeToString(cachedBytes, Base64.NO_WRAP)
                    } else {
                        cacheFile.delete()
                    }
                } catch (_: Throwable) {
                    try { cacheFile.delete() } catch (_: Throwable) {}
                }
            }

            return try {
                val contentUri = Uri.parse(uriStr)
                val bmp: Bitmap? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && contentUri.scheme == "content") {
                    try {
                        context.contentResolver.loadThumbnail(contentUri, Size(256, 256), null)
                    } catch (_: Throwable) {
                        null
                    }
                } else {
                    null
                } ?: run {
                    val boundsOpts = BitmapFactory.Options().apply { this.inJustDecodeBounds = true }
                    context.contentResolver.openInputStream(contentUri)?.use { stream ->
                        BitmapFactory.decodeStream(stream, null, boundsOpts)
                    }
                    val srcW = boundsOpts.outWidth
                    val srcH = boundsOpts.outHeight
                    if (srcW <= 0 || srcH <= 0) {
                        null
                    } else {
                        var sampleSize = 1
                        while (srcW / (sampleSize * 2) >= 256 && srcH / (sampleSize * 2) >= 256) {
                            sampleSize *= 2
                        }
                        val decodeOpts = BitmapFactory.Options().apply { this.inSampleSize = sampleSize }
                        context.contentResolver.openInputStream(contentUri)?.use { stream ->
                            BitmapFactory.decodeStream(stream, null, decodeOpts)
                        }
                    }
                }

                if (bmp == null) {
                    ""
                } else {
                    try {
                        val baos = ByteArrayOutputStream()
                        bmp.compress(Bitmap.CompressFormat.JPEG, 75, baos)
                        val bytes = baos.toByteArray()
                        if (isValidImageBytes(bytes)) {
                            writeCacheBytesAtomic(cacheFile, bytes)
                            "data:image/jpeg;base64," + Base64.encodeToString(bytes, Base64.NO_WRAP)
                        } else {
                            ""
                        }
                    } finally {
                        try { bmp.recycle() } catch (_: Throwable) {}
                    }
                }
            } catch (_: Throwable) {
                ""
            }
        }

        fun extractPrivateVideoInfo(context: Context, file: File): Pair<Long, String> {
            var durationMs = 0L
            var thumbBase64 = ""
            if (!file.exists() || !file.isFile || file.length() <= 0L) {
                return Pair(0L, "")
            }
            val thumbDir = File(context.cacheDir, PRIVATE_VIDEO_THUMBS_DIR_NAME)
            if (!thumbDir.exists()) thumbDir.mkdirs()
            val cacheFile = File(thumbDir, "${file.name}_${file.length()}.jpg")

            // Validate and reuse existing cached thumbnail without regenerating it
            if (cacheFile.exists() && cacheFile.length() > 0L) {
                try {
                    val cachedBytes = cacheFile.readBytes()
                    if (isValidImageBytes(cachedBytes)) {
                        thumbBase64 = "data:image/jpeg;base64," + Base64.encodeToString(cachedBytes, Base64.NO_WRAP)
                    } else {
                        cacheFile.delete()
                    }
                } catch (_: Throwable) {
                    try { cacheFile.delete() } catch (_: Throwable) {}
                }
            }

            val mmr = MediaMetadataRetriever()
            try {
                mmr.setDataSource(file.absolutePath)
                val durStr = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
                durationMs = durStr?.toLongOrNull() ?: 0L

                if (thumbBase64.isBlank()) {
                    val frame: Bitmap? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                        mmr.getScaledFrameAtTime(-1L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 320, 180)
                    } else {
                        mmr.getFrameAtTime(-1L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)?.let { raw ->
                            val w = raw.width.coerceAtLeast(1)
                            val h = raw.height.coerceAtLeast(1)
                            val scale = minOf(320f / w.toFloat(), 180f / h.toFloat(), 1f)
                            val sw = (w * scale).toInt().coerceAtLeast(1)
                            val sh = (h * scale).toInt().coerceAtLeast(1)
                            Bitmap.createScaledBitmap(raw, sw, sh, true)
                        }
                    }
                    if (frame != null) {
                        try {
                            val baos = ByteArrayOutputStream()
                            frame.compress(Bitmap.CompressFormat.JPEG, 75, baos)
                            val bytes = baos.toByteArray()
                            if (isValidImageBytes(bytes)) {
                                writeCacheBytesAtomic(cacheFile, bytes)
                                thumbBase64 = "data:image/jpeg;base64," + Base64.encodeToString(bytes, Base64.NO_WRAP)
                            }
                        } finally {
                            try { frame.recycle() } catch (_: Throwable) {}
                        }
                    }
                }
            } catch (_: Throwable) {
            } finally {
                try { mmr.release() } catch (_: Throwable) {}
            }
            return Pair(durationMs, thumbBase64)
        }

        fun checkDuplicateDownload(context: Context, sourceUrl: String): JSONObject? {
            val norm = normalizeUrl(sourceUrl)
            try {
                val all = getAllMetadata(context)
                val keys = all.keys()
                while (keys.hasNext()) {
                    val fileName = keys.next()
                    val item = all.getJSONObject(fileName)
                    val itemUrl = normalizeUrl(item.optString("sourceUrl", item.optString("url", "")))
                    if (itemUrl.isNotBlank() && itemUrl == norm) {
                        val uriStr = item.optString("fileUri", "")
                        val isPhoto = item.optString("type") == "photo"
                        if (uriStr.isNotBlank()) {
                            if (uriStr.startsWith("file://")) {
                                val privFile = resolvePrivateVideoFile(context, uriStr)
                                if (privFile != null && privFile.isFile && privFile.length() > 0L) {
                                    return item.apply {
                                        this.put("fileName", fileName)
                                    }
                                }
                            } else {
                                try {
                                    val uri = Uri.parse(uriStr)
                                    val col = if (isPhoto) arrayOf(MediaStore.Images.Media._ID) else arrayOf(MediaStore.Video.Media._ID)
                                    val cursor = context.contentResolver.query(uri, col, null, null, null)
                                    val exists = cursor?.use { it.count > 0 } ?: false
                                    if (exists) {
                                        return item.apply {
                                            this.put("fileName", fileName)
                                        }
                                    }
                                } catch (_: Exception) {}
                            }
                        }
                    }
                }
            } catch (_: Exception) {}
            return null
        }

        fun saveHistoryEntry(context: Context, entry: JSONObject) {
            try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val jsonStr = prefs.getString(PREF_HISTORY_KEY, "[]") ?: "[]"
                val existing = JSONArray(jsonStr)
                val newArray = JSONArray()
                newArray.put(entry)
                for (i in 0 until existing.length()) {
                    if (newArray.length() >= 200) break
                    val item = existing.getJSONObject(i)
                    val idMatch = item.optString("id") == entry.optString("id")
                    val urlMatch = (item.optString("url") + item.optLong("savedAt")) == (entry.optString("url") + entry.optLong("savedAt"))
                    if (!idMatch && !urlMatch) {
                        newArray.put(item)
                    }
                }
                prefs.edit().apply {
                    this.putString(PREF_HISTORY_KEY, newArray.toString())
                    this.apply()
                }
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }

        fun removeHistoryByUri(context: Context, uriStr: String) {
            try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val jsonStr = prefs.getString(PREF_HISTORY_KEY, "[]") ?: "[]"
                val existing = JSONArray(jsonStr)
                val newArray = JSONArray()
                for (i in 0 until existing.length()) {
                    val item = existing.getJSONObject(i)
                    if (item.optString("fileUri") != uriStr) {
                        newArray.put(item)
                    }
                }
                prefs.edit().apply {
                    this.putString(PREF_HISTORY_KEY, newArray.toString())
                    this.apply()
                }
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }

        fun getHistoryJson(context: Context): String {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            return prefs.getString(PREF_HISTORY_KEY, "[]") ?: "[]"
        }

        // ==================== FAILED LINKS ====================
        fun recordFailedLink(context: Context, url: String, platform: String, title: String, reason: String) {
            try {
                val norm = normalizeUrl(url)
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val jsonStr = prefs.getString(PREF_FAILED_LINKS_KEY, "[]") ?: "[]"
                val existing = JSONArray(jsonStr)
                var attempts = 1
                var existingId = "fail_" + System.currentTimeMillis()
                var existingTitle = title
                val list = mutableListOf<JSONObject>()

                for (i in 0 until existing.length()) {
                    val item = existing.getJSONObject(i)
                    val itemNorm = normalizeUrl(item.optString("url", ""))
                    if (itemNorm == norm) {
                        attempts = item.optInt("attempts", 1) + 1
                        existingId = item.optString("id", existingId)
                        if (existingTitle.isBlank() || existingTitle == "video") {
                            existingTitle = item.optString("title", existingTitle)
                        }
                    } else {
                        list.add(item)
                    }
                }

                val newEntry = JSONObject().apply {
                    this.put("id", existingId)
                    this.put("url", norm)
                    this.put("platform", if (platform.isNotBlank()) platform else detectPlatformName(norm))
                    this.put("title", if (existingTitle.isNotBlank()) existingTitle else "Stream")
                    this.put("reason", if (reason.isNotBlank()) reason else "Download failed")
                    this.put("failedAt", System.currentTimeMillis())
                    this.put("attempts", attempts)
                }

                val newArray = JSONArray()
                newArray.put(newEntry)
                for (item in list) {
                    if (newArray.length() >= 100) break
                    newArray.put(item)
                }

                prefs.edit().apply {
                    this.putString(PREF_FAILED_LINKS_KEY, newArray.toString())
                    this.apply()
                }
                instance?.notifyListeners("onFailedLinksChanged", JSObject(), true)
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }

        fun removeFailedLinkByUrl(context: Context, url: String) {
            try {
                val norm = normalizeUrl(url)
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val jsonStr = prefs.getString(PREF_FAILED_LINKS_KEY, "[]") ?: "[]"
                val existing = JSONArray(jsonStr)
                val newArray = JSONArray()
                var changed = false
                for (i in 0 until existing.length()) {
                    val item = existing.getJSONObject(i)
                    if (normalizeUrl(item.optString("url", "")) == norm) {
                        changed = true
                    } else {
                        newArray.put(item)
                    }
                }
                if (changed) {
                    prefs.edit().apply {
                        this.putString(PREF_FAILED_LINKS_KEY, newArray.toString())
                        this.apply()
                    }
                    instance?.notifyListeners("onFailedLinksChanged", JSObject(), true)
                }
            } catch (_: Exception) {}
        }

        fun removeFailedLinkById(context: Context, id: String): Boolean {
            try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val jsonStr = prefs.getString(PREF_FAILED_LINKS_KEY, "[]") ?: "[]"
                val existing = JSONArray(jsonStr)
                val newArray = JSONArray()
                var changed = false
                for (i in 0 until existing.length()) {
                    val item = existing.getJSONObject(i)
                    if (item.optString("id") == id) {
                        changed = true
                    } else {
                        newArray.put(item)
                    }
                }
                if (changed) {
                    prefs.edit().apply {
                        this.putString(PREF_FAILED_LINKS_KEY, newArray.toString())
                        this.apply()
                    }
                    instance?.notifyListeners("onFailedLinksChanged", JSObject(), true)
                }
                return changed
            } catch (_: Exception) {
                return false
            }
        }

        fun clearFailedLinks(context: Context) {
            try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                prefs.edit().apply {
                    this.putString(PREF_FAILED_LINKS_KEY, "[]")
                    this.apply()
                }
                instance?.notifyListeners("onFailedLinksChanged", JSObject(), true)
            } catch (_: Exception) {}
        }

        fun getFailedLinksArray(context: Context): JSONArray {
            return try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                JSONArray(prefs.getString(PREF_FAILED_LINKS_KEY, "[]") ?: "[]")
            } catch (_: Exception) {
                JSONArray()
            }
        }

        // ==================== FAVORITES & COLLECTIONS ====================
        fun isFavorite(context: Context, mediaKey: String): Boolean {
            if (mediaKey.isBlank()) return false
            return try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val set = prefs.getStringSet(PREF_FAVORITES_KEY, emptySet()) ?: emptySet()
                set.contains(mediaKey)
            } catch (_: Exception) {
                false
            }
        }

        fun toggleFavorite(context: Context, mediaKey: String): Boolean {
            if (mediaKey.isBlank()) return false
            return try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val set = HashSet(prefs.getStringSet(PREF_FAVORITES_KEY, emptySet()) ?: emptySet())
                val newState = if (set.contains(mediaKey)) {
                    set.remove(mediaKey)
                    false
                } else {
                    set.add(mediaKey)
                    true
                }
                prefs.edit().apply {
                    this.putStringSet(PREF_FAVORITES_KEY, set)
                    this.apply()
                }
                instance?.notifyListeners("onFavoritesChanged", JSObject().apply {
                    this.put("mediaKey", mediaKey)
                    this.put("isFavorite", newState)
                }, true)
                newState
            } catch (_: Exception) {
                false
            }
        }

        fun getFavoritesArray(context: Context): JSONArray {
            val arr = JSONArray()
            try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val set = prefs.getStringSet(PREF_FAVORITES_KEY, emptySet()) ?: emptySet()
                for (k in set) {
                    arr.put(k)
                }
            } catch (_: Exception) {}
            return arr
        }

        fun getCollectionsArray(context: Context): JSONArray {
            return try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                JSONArray(prefs.getString(PREF_COLLECTIONS_KEY, "[]") ?: "[]")
            } catch (_: Exception) {
                JSONArray()
            }
        }

        fun saveCollectionsArray(context: Context, arr: JSONArray) {
            try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                prefs.edit().apply {
                    this.putString(PREF_COLLECTIONS_KEY, arr.toString())
                    this.apply()
                }
                instance?.notifyListeners("onCollectionsChanged", JSObject(), true)
            } catch (_: Exception) {}
        }

        fun cleanUpDeletedMediaKeys(context: Context, deletedKeys: Set<String>) {
            if (deletedKeys.isEmpty()) return
            try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val favSet = HashSet(prefs.getStringSet(PREF_FAVORITES_KEY, emptySet()) ?: emptySet())
                var favChanged = false
                for (k in deletedKeys) {
                    if (favSet.remove(k)) favChanged = true
                }
                if (favChanged) {
                    prefs.edit().apply {
                        this.putStringSet(PREF_FAVORITES_KEY, favSet)
                        this.apply()
                    }
                }

                val collections = getCollectionsArray(context)
                var colChanged = false
                val newCols = JSONArray()
                for (i in 0 until collections.length()) {
                    val col = collections.getJSONObject(i)
                    val vKeys = col.optJSONArray("videoKeys") ?: JSONArray()
                    val newVKeys = JSONArray()
                    for (j in 0 until vKeys.length()) {
                        val k = vKeys.getString(j)
                        if (deletedKeys.contains(k)) {
                            colChanged = true
                        } else {
                            newVKeys.put(k)
                        }
                    }
                    col.put("videoKeys", newVKeys)
                    newCols.put(col)
                }
                if (colChanged) {
                    saveCollectionsArray(context, newCols)
                }
            } catch (_: Exception) {}
        }

        fun cleanUpDeletedMediaUris(context: Context, uris: List<String>) {
            if (uris.isEmpty()) return
            try {
                val keysToRemove = mutableSetOf<String>()
                val resolver = context.contentResolver
                for (uStr in uris) {
                    try {
                        val uri = Uri.parse(uStr)
                        if (uri.scheme == "file") {
                            val name = File(uri.path ?: "").name
                            if (name.isNotBlank()) {
                                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                                val favSet = prefs.getStringSet(PREF_FAVORITES_KEY, emptySet()) ?: emptySet()
                                favSet.filter { it.startsWith("${name}_") }.forEach { keysToRemove.add(it) }
                                val cols = getCollectionsArray(context)
                                for (i in 0 until cols.length()) {
                                    val vk = cols.getJSONObject(i).optJSONArray("videoKeys") ?: continue
                                    for (j in 0 until vk.length()) {
                                        val k = vk.optString(j, "")
                                        if (k.startsWith("${name}_")) keysToRemove.add(k)
                                    }
                                }
                            }
                        } else {
                            resolver.query(uri, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.SIZE), null, null, null)?.use { cursor ->
                                if (cursor.moveToFirst()) {
                                    val nIdx = cursor.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                                    val sIdx = cursor.getColumnIndex(MediaStore.MediaColumns.SIZE)
                                    val name = if (nIdx >= 0) cursor.getString(nIdx) ?: "" else ""
                                    val size = if (sIdx >= 0) cursor.getLong(sIdx) else 0L
                                    if (name.isNotBlank()) {
                                        keysToRemove.add("${name}_$size")
                                    }
                                }
                            }
                        }
                    } catch (_: Exception) {}
                }
                cleanUpDeletedMediaKeys(context, keysToRemove)
            } catch (_: Exception) {}
        }

        // ==================== STATS ====================
        fun recordDownloadStat(context: Context, platform: String, type: String, bytes: Long) {
            try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val sdf = SimpleDateFormat("yyyy-MM-dd", Locale.US)
                val todayStr = sdf.format(Date())

                val summaryStr = prefs.getString(PREF_STATS_SUMMARY_KEY, "{}") ?: "{}"
                val summary = JSONObject(summaryStr)
                val totalDl = summary.optLong("totalDownloads", 0L) + 1L
                val totalBytes = summary.optLong("totalBytes", 0L) + bytes.coerceAtLeast(0L)
                val vCount = summary.optLong("videoCount", 0L) + (if (type == "video" || type == "audio") 1L else 0L)
                val pCount = summary.optLong("photoCount", 0L) + (if (type == "photo") 1L else 0L)
                val fCount = summary.optLong("failedCount", 0L)

                val platObj = summary.optJSONObject("platforms") ?: JSONObject()
                val cleanPlat = cleanPlatformName(platform, "").ifBlank { "Other" }
                platObj.put(cleanPlat, platObj.optLong(cleanPlat, 0L) + 1L)

                summary.put("totalDownloads", totalDl)
                summary.put("totalBytes", totalBytes)
                summary.put("videoCount", vCount)
                summary.put("photoCount", pCount)
                summary.put("failedCount", fCount)
                summary.put("platforms", platObj)

                val recordsStr = prefs.getString(PREF_STATS_RECORDS_KEY, "[]") ?: "[]"
                val recordsArr = JSONArray(recordsStr)
                val newEntry = JSONObject().apply {
                    this.put("date", todayStr)
                    this.put("platform", cleanPlat)
                    this.put("type", type)
                    this.put("bytes", bytes)
                    this.put("ts", System.currentTimeMillis())
                }
                val newArr = JSONArray()
                newArr.put(newEntry)
                for (i in 0 until recordsArr.length()) {
                    if (newArr.length() >= 500) break
                    newArr.put(recordsArr.getJSONObject(i))
                }

                prefs.edit().apply {
                    this.putString(PREF_STATS_SUMMARY_KEY, summary.toString())
                    this.putString(PREF_STATS_RECORDS_KEY, newArr.toString())
                    this.apply()
                }
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }

        fun recordFailedStat(context: Context) {
            try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val summaryStr = prefs.getString(PREF_STATS_SUMMARY_KEY, "{}") ?: "{}"
                val summary = JSONObject(summaryStr)
                val fCount = summary.optLong("failedCount", 0L) + 1L
                summary.put("failedCount", fCount)
                prefs.edit().apply {
                    this.putString(PREF_STATS_SUMMARY_KEY, summary.toString())
                    this.apply()
                }
            } catch (_: Exception) {}
        }

        fun getStatsJson(context: Context): JSONObject {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val summaryStr = prefs.getString(PREF_STATS_SUMMARY_KEY, "{}") ?: "{}"
            val recordsStr = prefs.getString(PREF_STATS_RECORDS_KEY, "[]") ?: "[]"
            val summary = try { JSONObject(summaryStr) } catch (_: Exception) { JSONObject() }
            val records = try { JSONArray(recordsStr) } catch (_: Exception) { JSONArray() }

            val ret = JSONObject()
            val totalDl = summary.optLong("totalDownloads", 0L)
            val totalBytes = summary.optLong("totalBytes", 0L)
            val vCount = summary.optLong("videoCount", 0L)
            val pCount = summary.optLong("photoCount", 0L)
            val fCount = summary.optLong("failedCount", 0L)
            val totalAttempts = totalDl + fCount
            val successRate = if (totalAttempts > 0L) ((totalDl.toDouble() / totalAttempts.toDouble()) * 100.0) else 100.0

            ret.put("totalDownloads", totalDl)
            ret.put("totalBytes", totalBytes)
            ret.put("videoCount", vCount)
            ret.put("photoCount", pCount)
            ret.put("failedCount", fCount)
            ret.put("successRate", Math.round(successRate * 10.0) / 10.0)
            ret.put("platformCounts", summary.optJSONObject("platforms") ?: JSONObject())

            val dayDownloads = mutableMapOf<String, Long>()
            val dayBytes = mutableMapOf<String, Long>()
            for (i in 0 until records.length()) {
                val r = records.getJSONObject(i)
                val d = r.optString("date")
                if (d.isNotBlank()) {
                    dayDownloads[d] = (dayDownloads[d] ?: 0L) + 1L
                    dayBytes[d] = (dayBytes[d] ?: 0L) + r.optLong("bytes", 0L)
                }
            }

            var busiest = "None"
            var maxDls = 0L
            for ((d, count) in dayDownloads) {
                if (count > maxDls) {
                    maxDls = count
                    busiest = d
                }
            }
            ret.put("busiestDay", busiest)
            ret.put("averageBytes", if (totalDl > 0L) (totalBytes / totalDl) else 0L)

            val dailyArr = JSONArray()
            val sdf = SimpleDateFormat("yyyy-MM-dd", Locale.US)
            for (offset in 13 downTo 0) {
                val c = java.util.Calendar.getInstance()
                c.add(java.util.Calendar.DAY_OF_YEAR, -offset)
                val ds = sdf.format(c.time)
                val dayObj = JSONObject().apply {
                    this.put("date", ds)
                    this.put("downloads", dayDownloads[ds] ?: 0L)
                    this.put("bytes", dayBytes[ds] ?: 0L)
                }
                dailyArr.put(dayObj)
            }
            ret.put("dailyStats", dailyArr)
            return ret
        }

        fun getTodayStatsSummary(context: Context): JSONObject {
            val ret = JSONObject()
            try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val summaryStr = prefs.getString(PREF_STATS_SUMMARY_KEY, "{}") ?: "{}"
                val recordsStr = prefs.getString(PREF_STATS_RECORDS_KEY, "[]") ?: "[]"
                val summary = JSONObject(summaryStr)
                val records = JSONArray(recordsStr)
                val totalDl = summary.optLong("totalDownloads", 0L)
                val todayStr = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
                var todayCount = 0L
                var todayBytes = 0L
                for (i in 0 until records.length()) {
                    val r = records.getJSONObject(i)
                    if (r.optString("date") == todayStr) {
                        todayCount += 1L
                        todayBytes += r.optLong("bytes", 0L)
                    }
                }
                ret.put("hasStats", totalDl > 0L || records.length() > 0)
                ret.put("todayDownloads", todayCount)
                ret.put("todayBytes", todayBytes)
            } catch (_: Throwable) {
                ret.put("hasStats", false)
                ret.put("todayDownloads", 0L)
                ret.put("todayBytes", 0L)
            }
            return ret
        }

        fun resetStats(context: Context) {
            try {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                prefs.edit().apply {
                    this.putString(PREF_STATS_SUMMARY_KEY, "{}")
                    this.putString(PREF_STATS_RECORDS_KEY, "[]")
                    this.apply()
                }
            } catch (_: Exception) {}
        }

        fun extractAudioDirect(
            context: Context,
            srcUri: Uri,
            title: String?,
            onProgress: ((Int) -> Unit)? = null,
            onSuccess: ((outputUri: Uri, fileName: String) -> Unit)? = null,
            onError: ((String) -> Unit)? = null
        ) {
            Thread {
                var pfd: ParcelFileDescriptor? = null
                var outPfd: ParcelFileDescriptor? = null
                var extractor: MediaExtractor? = null
                var muxer: MediaMuxer? = null
                var outUri: Uri? = null

                try {
                    pfd = if (srcUri.scheme == "file") {
                        val privFile = resolvePrivateVideoFile(context, srcUri.toString())
                            ?: srcUri.path?.let { File(it) }
                            ?: throw IOException("Cannot locate video source file")
                        if (!privFile.exists()) {
                            throw IOException("Video source file does not exist")
                        }
                        ParcelFileDescriptor.open(privFile, ParcelFileDescriptor.MODE_READ_ONLY)
                    } else {
                        context.contentResolver.openFileDescriptor(srcUri, "r")
                            ?: throw IOException("Cannot open video source file")
                    }

                    extractor = MediaExtractor()
                    extractor.setDataSource(pfd.fileDescriptor)

                    var audioTrackIndex = -1
                    var audioFormat: MediaFormat? = null
                    for (i in 0 until extractor.trackCount) {
                        val format = extractor.getTrackFormat(i)
                        val mime = format.getString(MediaFormat.KEY_MIME) ?: ""
                        if (mime.startsWith("audio/")) {
                            audioTrackIndex = i
                            audioFormat = format
                            break
                        }
                    }

                    if (audioTrackIndex < 0 || audioFormat == null) {
                        throw IllegalStateException("No audio track found in this video")
                    }

                    val mime = audioFormat.getString(MediaFormat.KEY_MIME) ?: ""

                    var cleanTitle = (title ?: "OmniDrop_Audio").trim()
                    if (cleanTitle.isBlank()) cleanTitle = "OmniDrop_Audio"
                    cleanTitle = cleanTitle.replace("[\\\\/:*?\"<>|]".toRegex(), "_")
                    if (cleanTitle.endsWith(".mp4", ignoreCase = true)) {
                        cleanTitle = cleanTitle.substring(0, cleanTitle.length - 4)
                    }
                    if (cleanTitle.endsWith(".m4a", ignoreCase = true)) {
                        cleanTitle = cleanTitle.substring(0, cleanTitle.length - 4)
                    }
                    val finalFileName = "$cleanTitle.m4a"

                    val values = ContentValues().apply {
                        this.put(MediaStore.Audio.Media.DISPLAY_NAME, finalFileName)
                        this.put(MediaStore.Audio.Media.TITLE, cleanTitle)
                        this.put(MediaStore.Audio.Media.MIME_TYPE, "audio/mp4")
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            this.put(MediaStore.Audio.Media.RELATIVE_PATH, "Music/OmniDrop")
                            this.put(MediaStore.Audio.Media.IS_PENDING, 1)
                        }
                    }

                    outUri = context.contentResolver.insert(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, values)
                        ?: throw IOException("Could not create audio destination in Music/OmniDrop")

                    outPfd = context.contentResolver.openFileDescriptor(outUri, "w")
                        ?: throw IOException("Cannot write to audio destination in Music/OmniDrop")

                    muxer = try {
                        MediaMuxer(outPfd.fileDescriptor, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
                    } catch (e: Exception) {
                        throw IllegalArgumentException("Unsupported audio container for output: ${e.message}")
                    }

                    val muxerTrack = try {
                        muxer.addTrack(audioFormat)
                    } catch (e: Exception) {
                        throw IllegalArgumentException("Unsupported audio codec ($mime) for M4A container")
                    }

                    muxer.start()
                    extractor.selectTrack(audioTrackIndex)

                    val durationUs = try {
                        audioFormat.getLong(MediaFormat.KEY_DURATION)
                    } catch (_: Throwable) { 0L }

                    val maxBufferSize = try {
                        audioFormat.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE)
                    } catch (_: Throwable) {
                        64 * 1024
                    }.coerceAtLeast(64 * 1024)

                    val buffer = ByteBuffer.allocate(maxBufferSize)
                    val bufferInfo = MediaCodec.BufferInfo()
                    var lastProgressEmit = 0L

                    while (true) {
                        bufferInfo.offset = 0
                        bufferInfo.size = extractor.readSampleData(buffer, 0)
                        if (bufferInfo.size < 0) {
                            bufferInfo.size = 0
                            break
                        }
                        bufferInfo.presentationTimeUs = extractor.sampleTime
                        bufferInfo.flags = extractor.sampleFlags
                        muxer.writeSampleData(muxerTrack, buffer, bufferInfo)

                        val now = System.currentTimeMillis()
                        if (durationUs > 0L && now - lastProgressEmit > 120L) {
                            lastProgressEmit = now
                            val pct = ((bufferInfo.presentationTimeUs.toDouble() / durationUs.toDouble()) * 100.0).toInt().coerceIn(0, 99)
                            onProgress?.invoke(pct)
                        }
                        extractor.advance()
                    }

                    muxer.stop()
                    muxer.release()
                    muxer = null

                    outPfd.close()
                    outPfd = null

                    extractor.release()
                    extractor = null

                    pfd.close()
                    pfd = null

                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        val updateVals = ContentValues().apply {
                            this.put(MediaStore.Audio.Media.IS_PENDING, 0)
                        }
                        context.contentResolver.update(outUri, updateVals, null, null)
                    }

                    onProgress?.invoke(100)
                    onSuccess?.invoke(outUri, finalFileName)
                } catch (t: Throwable) {
                    try { muxer?.release() } catch (_: Throwable) {}
                    try { outPfd?.close() } catch (_: Throwable) {}
                    try { extractor?.release() } catch (_: Throwable) {}
                    try { pfd?.close() } catch (_: Throwable) {}
                    if (outUri != null) {
                        try { context.contentResolver.delete(outUri, null, null) } catch (_: Throwable) {}
                    }
                    onError?.invoke(t.message ?: "Audio extraction failed")
                }
            }.start()
        }

        fun startDetachedRetryDownload(
            context: Context,
            rawUrl: String,
            quality: String = "best",
            title: String = "Video",
            onComplete: (() -> Unit)? = null
        ) {
            val normalizedUrl = normalizeUrl(rawUrl)
            if (normalizedUrl.isBlank()) {
                onComplete?.invoke()
                return
            }
            if (inFlightDownloads.putIfAbsent(normalizedUrl, true) != null) {
                onComplete?.invoke()
                return
            }
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val savedQuality = prefs.getString("default_quality", "best") ?: "best"
            val effectiveReqQuality = if (quality.isNotBlank()) quality else savedQuality
            val backendUrl = prefs.getString("backend_url", "") ?: ""
            val apiKey = prefs.getString("api_key", "") ?: ""

            runDownloadPipeline(
                appContext = context.applicationContext,
                normalizedUrl = normalizedUrl,
                quality = effectiveReqQuality,
                rawTitle = title.ifBlank { "Video" },
                rawBackendUrl = backendUrl,
                apiKey = apiKey,
                callToResolve = null,
                onFinishedCallback = onComplete
            )
        }

        fun runDownloadPipeline(
            appContext: Context,
            normalizedUrl: String,
            quality: String,
            rawTitle: String,
            rawBackendUrl: String,
            apiKey: String?,
            callToResolve: PluginCall? = null,
            backupBackendUrlOverride: String? = null,
            backupApiKeyOverride: String? = null,
            autoSwitchOverride: Boolean? = null,
            skipInfoPrefetch: Boolean = false,
            cachedPlatform: String = "",
            cachedUploader: String = "",
            cachedThumbnail: String = "",
            cachedQualities: List<String> = emptyList(),
            onFinishedCallback: (() -> Unit)? = null
        ) {
            val candidates = buildCandidateServers(
                context = appContext,
                primaryOverride = rawBackendUrl,
                primaryKeyOverride = apiKey,
                backupOverride = backupBackendUrlOverride,
                backupApiKeyOverride = backupApiKeyOverride,
                autoSwitchOverride = autoSwitchOverride
            )

            val notifId = NotificationHelper.nextNotificationId()
            val control = ActiveDownloadControl(
                normalizedUrl = normalizedUrl,
                notifId = notifId,
                onCancelUiCallback = {
                    instance?.reportProgress(0, "Cancelled", 0.0)
                }
            )
            activeDownloadControls[normalizedUrl] = control

            Thread {
                var connection: HttpURLConnection? = null
                var inputStream: InputStream? = null
                var outputStream: OutputStream? = null
                var targetUri: Uri? = null
                var privatePartFile: File? = null
                var finalTitle = rawTitle
                var cleanPlatform = detectPlatformName(normalizedUrl)
                var streamSucceeded = false
                val operationStartMs = System.currentTimeMillis()
                val maxOperationMs = 300_000L
                var effectiveQuality = resolveEffectiveQuality(appContext, quality)

                fun notifyProgressUpdate(percent: Int, statusText: String, speedMb: Double = 0.0) {
                    instance?.reportProgress(percent, statusText, speedMb)
                }

                try {
                    if (control.cancelled.get()) throw InterruptedException("Cancelled")
                    if (candidates.isEmpty()) {
                        throw IOException("Backend URL not configured in Settings.")
                    }

                    val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    val fallbackToBest = prefs.getBoolean("fallback_to_best", true)
                    val notifyFinish = prefs.getBoolean("notify_download_finish", true)
                    val notifyFail = prefs.getBoolean("notify_download_fail", true)

                    val jobIdempotencyKey = "od-${UUID.randomUUID()}"
                    var winningFailoverUsed = false

                    var downloadResp: HttpResponseData? = null
                    var winningServer: ServerEndpoint = candidates[0]
                    var thumbnail = cachedThumbnail
                    var uploader = cachedUploader.ifBlank { "Creator" }
                    var cleanTitle = finalTitle
                    var fileName = ""
                    var isAudio = effectiveQuality.equals("audio", ignoreCase = true)
                    var mediaType = if (isAudio) "audio/mpeg" else "video/mp4"

                    NotificationHelper.showDownloadProgressNotification(
                        context = appContext,
                        notifId = notifId,
                        downloadUrl = normalizedUrl,
                        title = finalTitle.ifBlank { "OmniDrop Download" },
                        percent = 0,
                        speedMb = 0.0,
                        isIndeterminate = true,
                        statusOverride = "Connecting..."
                    )

                    for (serverIdx in candidates.indices) {
                        if (control.cancelled.get()) throw InterruptedException("Cancelled")
                        val server = candidates[serverIdx]
                        val hasNextCandidate = serverIdx < candidates.size - 1
                        val isFailoverAttempt = serverIdx > 0
                        val roleTag = if (server.role == "backup") "[BACKUP] " else ""
                        val currentBaseUrl = server.baseUrl
                        val currentApiKey = server.apiKey
                        val endpoint = "$currentBaseUrl/download"

                        notifyProgressUpdate(10, if (skipInfoPrefetch) "${roleTag}Connecting to server..." else "${roleTag}CONNECTING... Fetching details")

                        var platform = cachedPlatform
                        val availableQualities = HashSet<String>(cachedQualities.map { it.lowercase(Locale.US) })
                        var infoAbortToNextServer = false

                        if (!skipInfoPrefetch) {
                            try {
                                val infoEndpoint = "$currentBaseUrl/info"
                                val infoHeaders = HashMap<String, String>().apply {
                                    this["Content-Type"] = "application/json; charset=UTF-8"
                                    if (currentApiKey.isNotBlank()) {
                                        this["x-api-key"] = currentApiKey
                                    }
                                }
                                val iPayload = JSONObject().apply {
                                    this.put("url", normalizedUrl)
                                }
                                val infoResp = httpRequest(
                                    context = appContext,
                                    method = "POST",
                                    url = infoEndpoint,
                                    headers = infoHeaders,
                                    body = iPayload.toString(),
                                    connectTimeoutMs = 20000,
                                    readTimeoutMs = 35000,
                                    streamBody = false,
                                    serverRole = server.role,
                                    failoverUsed = isFailoverAttempt,
                                    connectionRefCallback = { control.connection = it }
                                )
                                control.connection = null
                                if (infoResp.statusCode in 200..299) {
                                    val respStr = infoResp.bodyText()
                                    if (respStr.isNotBlank()) {
                                        val json = JSONObject(respStr)
                                        if (json.has("title") && !json.optString("title").isNullOrBlank()) {
                                            finalTitle = json.optString("title")
                                        }
                                        thumbnail = json.optString("thumbnail", thumbnail)
                                        uploader = json.optString("uploader", uploader)
                                        platform = json.optString("platform", platform)
                                        val qArr = json.optJSONArray("qualities")
                                        if (qArr != null) {
                                            for (qi in 0 until qArr.length()) {
                                                val qItem = qArr.optString(qi, "").lowercase(Locale.US)
                                                if (qItem.isNotBlank()) availableQualities.add(qItem)
                                            }
                                        }
                                    }
                                } else if ((infoResp.isConnectionError || infoResp.isConnectTimeout) && hasNextCandidate) {
                                    infoAbortToNextServer = true
                                }
                            } catch (_: Throwable) {}
                        }

                        if (infoAbortToNextServer && hasNextCandidate) {
                            val nextLabel = if (candidates[serverIdx + 1].role == "backup") "backup" else "primary"
                            notifyProgressUpdate(14, "Switching to $nextLabel server...")
                            continue
                        }

                        if (control.cancelled.get()) throw InterruptedException("Cancelled")

                        cleanPlatform = cleanPlatformName(platform, normalizedUrl)
                        val sdf = SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US)
                        val dateStr = sdf.format(Date())
                        if (finalTitle.isBlank() || finalTitle.equals("video", ignoreCase = true) || finalTitle.startsWith("OmniDrop", ignoreCase = true)) {
                            finalTitle = "$cleanPlatform video - $dateStr"
                        }

                        effectiveQuality = resolveEffectiveQuality(appContext, quality)
                        if (fallbackToBest && availableQualities.isNotEmpty() && !effectiveQuality.equals("best", ignoreCase = true) && !effectiveQuality.equals("audio", ignoreCase = true)) {
                            if (!availableQualities.contains(effectiveQuality.lowercase(Locale.US))) {
                                effectiveQuality = "best"
                            }
                        }

                        isAudio = effectiveQuality.equals("audio", ignoreCase = true)
                        val ext = if (isAudio) ".mp3" else ".mp4"
                        mediaType = if (isAudio) "audio/mpeg" else "video/mp4"

                        cleanTitle = finalTitle
                            .replace("[\\\\/:*?\"<>|\\r\\n]".toRegex(), "_")
                            .replace("\\s+".toRegex(), " ")
                            .trim()
                            .take(80)
                            .ifBlank { "$cleanPlatform video - $dateStr" }
                        fileName = buildStyledFileName(appContext, cleanTitle, cleanPlatform, ext)

                        val dlHeaders = HashMap<String, String>().apply {
                            this["Content-Type"] = "application/json; charset=UTF-8"
                            this["Accept"] = "*/*"
                            this["x-idempotency-key"] = jobIdempotencyKey
                            if (currentApiKey.isNotBlank()) {
                                this["x-api-key"] = currentApiKey
                            }
                        }

                        var shouldFailover = false
                        val maxAttempts = 6
                        for (attempt in 1..maxAttempts) {
                            if (control.cancelled.get()) throw InterruptedException("Cancelled")
                            val elapsedTotal = System.currentTimeMillis() - operationStartMs
                            if (elapsedTotal >= maxOperationMs) {
                                throw IOException("Timed out after 5m limit")
                            }

                            val statusMsg = if (attempt == 1) {
                                "${roleTag}Connecting..."
                            } else {
                                "${roleTag}Waking server... attempt $attempt/$maxAttempts"
                            }
                            notifyProgressUpdate(15 + (attempt * 2), statusMsg)
                            NotificationHelper.showDownloadProgressNotification(
                                context = appContext,
                                notifId = notifId,
                                downloadUrl = normalizedUrl,
                                title = finalTitle,
                                percent = 0,
                                speedMb = 0.0,
                                isIndeterminate = true,
                                statusOverride = statusMsg
                            )

                            val jsonPayload = JSONObject().apply {
                                this.put("url", normalizedUrl)
                                this.put("quality", effectiveQuality)
                            }

                            var resp = httpRequest(
                                context = appContext,
                                method = "POST",
                                url = endpoint,
                                headers = dlHeaders,
                                body = jsonPayload.toString(),
                                connectTimeoutMs = 30000,
                                readTimeoutMs = 180000,
                                streamBody = true,
                                serverRole = server.role,
                                retryCount = attempt - 1,
                                failoverUsed = isFailoverAttempt,
                                connectionRefCallback = {
                                    connection = it
                                    control.connection = it
                                }
                            )

                            if (control.cancelled.get()) throw InterruptedException("Cancelled")

                            // Only fall back to best quality on format/media client errors, never auth/server/timeout errors
                            if (resp.statusCode in listOf(400, 404, 422) &&
                                fallbackToBest &&
                                !effectiveQuality.equals("best", ignoreCase = true) &&
                                !effectiveQuality.equals("audio", ignoreCase = true)
                            ) {
                                effectiveQuality = "best"
                                isAudio = false
                                mediaType = "video/mp4"
                                val fallbackPayload = JSONObject().apply {
                                    this.put("url", normalizedUrl)
                                    this.put("quality", effectiveQuality)
                                }
                                resp = httpRequest(
                                    context = appContext,
                                    method = "POST",
                                    url = endpoint,
                                    headers = dlHeaders,
                                    body = fallbackPayload.toString(),
                                    connectTimeoutMs = 30000,
                                    readTimeoutMs = 180000,
                                    streamBody = true,
                                    serverRole = server.role,
                                    retryCount = attempt - 1,
                                    failoverUsed = isFailoverAttempt,
                                    connectionRefCallback = {
                                        connection = it
                                        control.connection = it
                                    }
                                )
                                if (control.cancelled.get()) throw InterruptedException("Cancelled")
                            }

                            if (resp.statusCode in 200..299 && resp.inputStream != null) {
                                downloadResp = resp
                                winningServer = server
                                winningFailoverUsed = isFailoverAttempt
                                break
                            }

                            if (resp.isNoInternet) {
                                val offlineMsg = "No internet"
                                recordFailedLink(appContext, normalizedUrl, cleanPlatform, finalTitle, offlineMsg)
                                recordFailedStat(appContext)
                                if (notifyFail) {
                                    NotificationHelper.showDownloadFailedNotification(
                                        context = appContext,
                                        title = "Download Failed",
                                        message = offlineMsg,
                                        failedUrl = normalizedUrl,
                                        quality = effectiveQuality
                                    )
                                }
                                callToResolve?.reject(offlineMsg)
                                return@Thread
                            }

                            if ((resp.isConnectionError || resp.isConnectTimeout) && hasNextCandidate) {
                                val nextLabel = if (candidates[serverIdx + 1].role == "backup") "backup" else "primary"
                                val switchText = "Switching to $nextLabel server..."
                                notifyProgressUpdate(14, switchText)
                                NotificationHelper.showDownloadProgressNotification(
                                    context = appContext,
                                    notifId = notifId,
                                    downloadUrl = normalizedUrl,
                                    title = finalTitle,
                                    percent = 0,
                                    speedMb = 0.0,
                                    isIndeterminate = true,
                                    statusOverride = switchText
                                )
                                shouldFailover = true
                                break
                            }

                            val isWakeRetryable = (
                                resp.isTimeout ||
                                resp.isConnectionError ||
                                resp.isDnsFailure ||
                                resp.statusCode == 502 ||
                                resp.statusCode == 503 ||
                                resp.statusCode == 504
                            )

                            if (!isWakeRetryable) {
                                val immediateMsg = resp.friendlyError.ifBlank { "Server returned ${resp.statusCode}" }
                                recordFailedLink(appContext, normalizedUrl, cleanPlatform, finalTitle, immediateMsg)
                                recordFailedStat(appContext)
                                if (notifyFail) {
                                    NotificationHelper.showDownloadFailedNotification(
                                        context = appContext,
                                        title = "Download Failed",
                                        message = immediateMsg.take(120),
                                        failedUrl = normalizedUrl,
                                        quality = effectiveQuality
                                    )
                                }
                                callToResolve?.reject(immediateMsg)
                                return@Thread
                            }

                            if (attempt < maxAttempts) {
                                val remainingMs = maxOperationMs - (System.currentTimeMillis() - operationStartMs)
                                if (remainingMs <= 0L) {
                                    if (hasNextCandidate) {
                                        shouldFailover = true
                                        break
                                    }
                                    throw IOException("Timed out after 5m limit (${resp.friendlyError})")
                                }
                                val nextWakeMsg = "${roleTag}Server is waking up... attempt ${attempt + 1}/$maxAttempts"
                                notifyProgressUpdate(15 + (attempt * 2), nextWakeMsg)
                                NotificationHelper.showDownloadProgressNotification(
                                    context = appContext,
                                    notifId = notifId,
                                    downloadUrl = normalizedUrl,
                                    title = finalTitle,
                                    percent = 0,
                                    speedMb = 0.0,
                                    isIndeterminate = true,
                                    statusOverride = nextWakeMsg
                                )
                                var slept = 0L
                                val waitMs = minOf(computeBackoffDelayMs(attempt, 1800L, 9000L), remainingMs)
                                while (slept < waitMs) {
                                    if (control.cancelled.get()) throw InterruptedException("Cancelled")
                                    val step = minOf(200L, waitMs - slept)
                                    Thread.sleep(step)
                                    slept += step
                                }
                            } else if (hasNextCandidate) {
                                val nextLabel = if (candidates[serverIdx + 1].role == "backup") "backup" else "primary"
                                notifyProgressUpdate(14, "Server timed out — switching to $nextLabel server...")
                                shouldFailover = true
                                break
                            } else {
                                val finalErr = resp.friendlyError.ifBlank { "Server failed after $maxAttempts attempts" }
                                recordFailedLink(appContext, normalizedUrl, cleanPlatform, finalTitle, finalErr)
                                recordFailedStat(appContext)
                                if (notifyFail) {
                                    NotificationHelper.showDownloadFailedNotification(
                                        context = appContext,
                                        title = "Download Failed",
                                        message = finalErr.take(120),
                                        failedUrl = normalizedUrl,
                                        quality = effectiveQuality
                                    )
                                }
                                callToResolve?.reject(finalErr)
                                return@Thread
                            }
                        }

                        if (downloadResp != null || !shouldFailover) {
                            break
                        }
                    }

                    val activeResp = downloadResp ?: throw IOException("No response stream from server")
                    setStickyActiveRole(appContext, winningServer.role)
                    connection = activeResp.connection
                    control.connection = connection
                    val responseStream = activeResp.inputStream ?: throw IOException("Empty response stream from server")

                    val contentType = activeResp.contentType.orEmpty()
                    if (contentType.contains("application/zip", ignoreCase = true)) {
                        notifyProgressUpdate(35, "DOWNLOADING...")
                        val zis = ZipInputStream(responseStream)
                        val resolver = appContext.contentResolver
                        val savedUris = ArrayList<Uri>()
                        var zipEntry = zis.nextEntry
                        var photoIndex = 0

                        while (zipEntry != null) {
                            if (control.cancelled.get()) throw InterruptedException("Cancelled")
                            val entryName = zipEntry.name
                            if (!zipEntry.isDirectory && (entryName.endsWith(".jpg", ignoreCase = true) || entryName.endsWith(".jpeg", ignoreCase = true) || entryName.endsWith(".png", ignoreCase = true) || entryName.endsWith(".webp", ignoreCase = true))) {
                                photoIndex++
                                val paddedNum = String.format(Locale.US, "%02d", photoIndex)
                                val cleanPhotoTitle = finalTitle
                                    .replace("[\\\\/:*?\"<>|\\r\\n]".toRegex(), "_")
                                    .replace("\\s+".toRegex(), " ")
                                    .trim()
                                    .take(60)
                                    .ifBlank { "TikTok_photo" }
                                val photoDisplayName = "${cleanPhotoTitle}_$paddedNum.jpg"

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
                                            if (control.cancelled.get()) throw InterruptedException("Cancelled")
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
                                    val pct = (35 + (photoIndex * 5)).coerceAtMost(95)
                                    notifyProgressUpdate(pct, "Saving photo $photoIndex to Pictures/OmniDrop...")
                                    NotificationHelper.showDownloadProgressNotification(
                                        context = appContext,
                                        notifId = notifId,
                                        downloadUrl = normalizedUrl,
                                        title = finalTitle,
                                        percent = pct,
                                        speedMb = 0.0,
                                        isIndeterminate = true,
                                        statusOverride = "Saving photo $photoIndex..."
                                    )
                                }
                            }
                            zis.closeEntry()
                            zipEntry = zis.nextEntry
                        }
                        zis.close()

                        val totalPhotos = savedUris.size
                        streamSucceeded = true
                        val firstUri = savedUris.firstOrNull()?.toString() ?: ""
                        val archiveFileName = "$finalTitle [TikTok photos]"
                        val photoUriStrings = savedUris.map { it.toString() }
                        val localPhotoThumb = if (firstUri.isNotBlank()) extractPhotoThumbnailBase64(appContext, firstUri) else ""
                        val safeRemoteThumb = sanitizeRemoteThumbnailUrl(thumbnail)
                        val effectiveThumb = if (isValidDataImageUri(localPhotoThumb)) localPhotoThumb else safeRemoteThumb

                        notifyProgressUpdate(100, "Saved $totalPhotos photos to Pictures/OmniDrop!")
                        NotificationHelper.cancelNotification(appContext, notifId)

                        if (notifyFinish) {
                            NotificationHelper.showDownloadFinishedNotification(
                                context = appContext,
                                title = finalTitle,
                                message = if (totalPhotos == 1) "Saved 1 photo" else "Saved $totalPhotos photos",
                                filePath = firstUri,
                                isImage = true,
                                thumbnailUrl = safeRemoteThumb,
                                photoUris = photoUriStrings
                            )
                        }

                        val metaObj = JSONObject().apply {
                            this.put("type", "photo")
                            this.put("title", finalTitle)
                            this.put("platform", "TikTok")
                            this.put("uploader", uploader)
                            this.put("thumbnail", effectiveThumb)
                            this.put("thumbnailUrl", safeRemoteThumb)
                            this.put("sourceUrl", normalizedUrl)
                            this.put("imageCount", totalPhotos)
                            this.put("downloadTime", System.currentTimeMillis())
                            this.put("fileName", archiveFileName)
                            this.put("fileUri", firstUri)
                        }
                        saveVideoMetadata(appContext, archiveFileName, metaObj)

                        val entryObj = JSONObject().apply {
                            this.put("id", "dl_" + System.currentTimeMillis())
                            this.put("type", "photo")
                            this.put("url", normalizedUrl)
                            this.put("title", finalTitle)
                            this.put("thumbnail", effectiveThumb)
                            this.put("uploader", uploader)
                            this.put("platform", "TikTok")
                            this.put("quality", "photo")
                            this.put("imageCount", totalPhotos)
                            this.put("savedAt", System.currentTimeMillis())
                            this.put("fileName", archiveFileName)
                            this.put("fileUri", firstUri)
                        }
                        saveHistoryEntry(appContext, entryObj)
                        instance?.emitNativeDownloadFinished(entryObj)
                        instance?.emitLibraryChanged()
                        removeFailedLinkByUrl(appContext, normalizedUrl)
                        recordDownloadStat(appContext, "TikTok", "photo", (totalPhotos.toLong() * 800L * 1024L))

                        val res = JSObject().apply {
                            this.put("fileName", archiveFileName)
                            this.put("uri", firstUri)
                            this.put("type", "photo")
                            this.put("imageCount", totalPhotos)
                            this.put("usedServer", winningServer.role)
                        }
                        callToResolve?.resolve(res)
                        return@Thread
                    }

                    val relativeFolder = if (isAudio) "Music/OmniDrop" else "OmniDrop"
                    notifyProgressUpdate(30, "DOWNLOADING...")

                    val resolver = appContext.contentResolver
                    var finalDestFile: File? = null
                    var savedDisplayName = fileName

                    if (isAudio) {
                        val contentValues = ContentValues().apply {
                            this.put(MediaStore.MediaColumns.DISPLAY_NAME, fileName)
                            this.put(MediaStore.MediaColumns.MIME_TYPE, mediaType)

                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                                this.put(MediaStore.MediaColumns.RELATIVE_PATH, relativeFolder)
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
                            callToResolve?.reject("Failed to create MediaStore entry in phone music folder.")
                            return@Thread
                        }
                        control.targetUri = targetUri

                        outputStream = resolver.openOutputStream(targetUri)
                        if (outputStream == null) {
                            callToResolve?.reject("Failed to open output stream to phone music folder.")
                            return@Thread
                        }
                        control.outputStream = outputStream
                    } else {
                        val videosDir = getPrivateVideosDir(appContext)
                        val dest = createUniquePrivateVideoFile(appContext, fileName)
                        finalDestFile = dest
                        savedDisplayName = dest.name
                        val part = File(videosDir, ".part_${System.currentTimeMillis()}_${dest.name}")
                        privatePartFile = part
                        control.targetFile = part
                        outputStream = java.io.FileOutputStream(part)
                        control.outputStream = outputStream
                    }

                    inputStream = responseStream
                    val totalBytes = activeResp.contentLength
                    var bytesCopied: Long = 0
                    val buffer = ByteArray(32 * 1024)
                    var bytesRead: Int
                    val speedSamples = java.util.ArrayDeque<Pair<Long, Long>>()
                    var lastByteTime: Long = System.currentTimeMillis()
                    var lastProgressReportTime: Long = System.currentTimeMillis()
                    var lastNotifUpdateTime: Long = 0L
                    var firstBytesReported = false

                    while (responseStream.read(buffer).also { bytesRead = it } != -1) {
                        if (control.cancelled.get()) throw InterruptedException("Cancelled")
                        outputStream.write(buffer, 0, bytesRead)
                        bytesCopied += bytesRead
                        val now = System.currentTimeMillis()
                        lastByteTime = now

                        if (!firstBytesReported) {
                            firstBytesReported = true
                            speedSamples.addLast(Pair(now, bytesCopied))
                            notifyProgressUpdate(40, "DOWNLOADING...", 0.0)
                        }

                        val elapsedMs = now - lastProgressReportTime
                        if (elapsedMs >= 350L) {
                            speedSamples.addLast(Pair(now, bytesCopied))
                            val cutoff = now - 3000L
                            while (speedSamples.size > 2 && speedSamples.first().first < cutoff) {
                                speedSamples.removeFirst()
                            }
                            val speedMb = if (speedSamples.size >= 2 && (now - lastByteTime) <= 2500L) {
                                val oldest = speedSamples.first()
                                val dtSec = (now - oldest.first).toDouble() / 1000.0
                                val dBytes = bytesCopied - oldest.second
                                if (dtSec >= 0.2 && dBytes > 0L) {
                                    (dBytes.toDouble() / (1024.0 * 1024.0)) / dtSec
                                } else {
                                    0.0
                                }
                            } else {
                                0.0
                            }
                            lastProgressReportTime = now
                            val pct = if (totalBytes > 0) {
                                (40 + (bytesCopied.toDouble() / totalBytes * 55)).toInt().coerceIn(40, 95)
                            } else {
                                75
                            }
                            val notifPct = if (totalBytes > 0) {
                                ((bytesCopied * 100L) / totalBytes).toInt().coerceIn(1, 99)
                            } else {
                                50
                            }
                            val mb = String.format(Locale.US, "%.1f", bytesCopied / (1024.0 * 1024.0))
                            val statusLine = if ((now - lastByteTime) >= 4000L) {
                                "Waiting for data... $mb MB"
                            } else {
                                "DOWNLOADING... $mb MB"
                            }
                            notifyProgressUpdate(pct, statusLine, speedMb)
                            if (now - lastNotifUpdateTime >= 600L) {
                                lastNotifUpdateTime = now
                                NotificationHelper.showDownloadProgressNotification(
                                    context = appContext,
                                    notifId = notifId,
                                    downloadUrl = normalizedUrl,
                                    title = finalTitle,
                                    percent = notifPct,
                                    speedMb = speedMb,
                                    isIndeterminate = (totalBytes <= 0L)
                                )
                            }
                        }
                    }
                    if (control.cancelled.get()) throw InterruptedException("Cancelled")
                    if (bytesCopied <= 0L) {
                        throw IOException("Downloaded file is empty")
                    }
                    outputStream.flush()
                    outputStream.close()
                    outputStream = null
                    control.outputStream = null

                    if (isAudio) {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && targetUri != null) {
                            val updateValues = ContentValues().apply {
                                this.put(MediaStore.MediaColumns.IS_PENDING, 0)
                            }
                            resolver.update(targetUri, updateValues, null, null)
                        }
                    } else {
                        val dest = finalDestFile ?: throw IOException("Missing private video destination")
                        val part = privatePartFile ?: throw IOException("Missing partial video file")
                        if (!part.renameTo(dest)) {
                            part.copyTo(dest, overwrite = true)
                            part.delete()
                        }
                        if (!dest.exists() || dest.length() <= 0L) {
                            throw IOException("Failed to finalize private video file")
                        }
                        privatePartFile = null
                        control.targetFile = null
                        targetUri = Uri.fromFile(dest)
                        control.targetUri = targetUri
                    }

                    streamSucceeded = true
                    val finalUriStr = targetUri?.toString() ?: ""
                    val safeRemoteThumb = sanitizeRemoteThumbnailUrl(thumbnail)
                    val localVideoThumb = if (!isAudio && finalDestFile != null) {
                        extractPrivateVideoInfo(appContext, finalDestFile!!).second
                    } else {
                        ""
                    }
                    val effectiveThumb = if (isValidDataImageUri(localVideoThumb)) localVideoThumb else safeRemoteThumb

                    notifyProgressUpdate(100, "Saved to $relativeFolder!")
                    NotificationHelper.cancelNotification(appContext, notifId)

                    if (notifyFinish) {
                        NotificationHelper.showDownloadFinishedNotification(
                            context = appContext,
                            title = finalTitle,
                            message = "$savedDisplayName saved to $relativeFolder",
                            filePath = finalUriStr,
                            isImage = false,
                            isAudio = isAudio,
                            bytesCopied = bytesCopied,
                            folderPath = relativeFolder,
                            thumbnailUrl = safeRemoteThumb
                        )
                    }

                    val metaObj = JSONObject().apply {
                        this.put("title", finalTitle)
                        this.put("platform", cleanPlatform)
                        this.put("uploader", uploader)
                        this.put("thumbnail", effectiveThumb)
                        this.put("thumbnailUrl", safeRemoteThumb)
                        this.put("sourceUrl", normalizedUrl)
                        this.put("downloadTime", System.currentTimeMillis())
                        this.put("fileName", savedDisplayName)
                        this.put("fileUri", finalUriStr)
                    }
                    saveVideoMetadata(appContext, savedDisplayName, metaObj)

                    val entryObj = JSONObject().apply {
                        this.put("id", "dl_" + System.currentTimeMillis())
                        this.put("url", normalizedUrl)
                        this.put("title", finalTitle)
                        this.put("thumbnail", effectiveThumb)
                        this.put("uploader", uploader)
                        this.put("platform", cleanPlatform)
                        this.put("quality", effectiveQuality)
                        this.put("savedAt", System.currentTimeMillis())
                        this.put("fileName", savedDisplayName)
                        this.put("fileUri", finalUriStr)
                    }
                    saveHistoryEntry(appContext, entryObj)
                    instance?.emitNativeDownloadFinished(entryObj)
                    instance?.emitLibraryChanged()
                    removeFailedLinkByUrl(appContext, normalizedUrl)
                    recordDownloadStat(appContext, cleanPlatform, if (isAudio) "audio" else "video", bytesCopied)

                    val res = JSObject().apply {
                        this.put("fileName", savedDisplayName)
                        this.put("uri", finalUriStr)
                        this.put("usedServer", winningServer.role)
                        this.put("requestId", activeResp.headers["x-omnidrop-request-id"] ?: jobIdempotencyKey)
                        this.put("bytesDownloaded", bytesCopied)
                        this.put("durationMs", System.currentTimeMillis() - operationStartMs)
                        this.put("failoverUsed", winningFailoverUsed)
                    }
                    callToResolve?.resolve(res)

                } catch (t: Throwable) {
                    privatePartFile?.let { part ->
                        try { if (part.exists()) part.delete() } catch (_: Exception) {}
                    }
                    if (targetUri != null) {
                        if (targetUri.scheme == "file") {
                            try { targetUri.path?.let { p -> File(p).delete() } } catch (_: Exception) {}
                        } else {
                            try { appContext.contentResolver.delete(targetUri, null, null) } catch (_: Exception) {}
                        }
                    }
                    if (control.cancelled.get()) {
                        notifyProgressUpdate(0, "Cancelled", 0.0)
                        callToResolve?.reject("Download cancelled")
                    } else {
                        val rawErr = t.message ?: "Unknown error"
                        recordFailedLink(appContext, normalizedUrl, cleanPlatform, finalTitle, rawErr)
                        recordFailedStat(appContext)
                        val notifyFailPref = try {
                            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                                .getBoolean("notify_download_fail", true)
                        } catch (_: Throwable) { true }
                        if (notifyFailPref) {
                            NotificationHelper.showDownloadFailedNotification(
                                context = appContext,
                                title = "Download Failed",
                                message = rawErr.take(120),
                                failedUrl = normalizedUrl,
                                quality = effectiveQuality
                            )
                        }
                        callToResolve?.reject(rawErr)
                    }
                } finally {
                    NotificationHelper.cancelNotification(appContext, notifId)
                    activeDownloadControls.remove(normalizedUrl)
                    inFlightDownloads.remove(normalizedUrl)
                    try { inputStream?.close() } catch (_: Exception) {}
                    try { outputStream?.close() } catch (_: Exception) {}
                    if (!streamSucceeded || control.cancelled.get()) {
                        try { connection?.disconnect() } catch (_: Throwable) {}
                    }
                    try { onFinishedCallback?.invoke() } catch (_: Throwable) {}
                }
            }.start()
        }
    }

    override fun load() {
        super.load()
        instance = this
        try {
            val updatesDir = java.io.File(context.cacheDir, "updates")
            if (updatesDir.exists()) {
                updatesDir.deleteRecursively()
            }
        } catch (_: Exception) {}
        applyPrivacyScreenFlag()
        val intent = activity.intent
        handleIncomingIntent(intent)
    }

    override fun handleOnNewIntent(intent: Intent?) {
        super.handleOnNewIntent(intent)
        handleIncomingIntent(intent)
    }

    private fun handleIncomingIntent(intent: Intent?) {
        if (intent == null) return
        val notifId = intent.getIntExtra("notif_id", -1)
        if (notifId > 0) {
            NotificationHelper.cancelNotification(context, notifId)
        }
        val action = intent.action
        val type = intent.type

        if (Intent.ACTION_SEND == action && type != null && "text/plain" == type) {
            val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT)
            if (!sharedText.isNullOrBlank()) {
                val normalized = normalizeUrl(sharedText)
                lastReceivedUrl = normalized
                notifyUrlReceived(normalized)
            }
        } else if (intent.hasExtra("url_to_download")) {
            val url = intent.getStringExtra("url_to_download")
            if (!url.isNullOrBlank()) {
                val normalized = normalizeUrl(url)
                lastReceivedUrl = normalized
                notifyUrlReceived(normalized)
            }
        }

        val openTab = intent.getStringExtra("open_tab")
        val notifMessage = intent.getStringExtra("notif_message") ?: ""
        if (!openTab.isNullOrBlank()) {
            val ret = JSObject().apply {
                this.put("tab", openTab)
                if (notifMessage.isNotBlank()) {
                    this.put("message", notifMessage)
                }
            }
            notifyListeners("openTab", ret, true)
            if (openTab == "settings") {
                notifyListeners("openSettingsTab", ret, true)
            }
        }
    }

    private var savedDeleteCall: PluginCall? = null
    private var savedDeleteDirectCount: Int = 0
    private var savedDeletePendingUris: List<String> = emptyList()

    private var savedRenameCall: PluginCall? = null
    private var savedRenameUri: String? = null
    private var savedRenameNewTitle: String? = null
    private var savedRenameNewPlatform: String? = null

    override fun handleOnResume() {
        super.handleOnResume()
        FloatingBubbleService.setOmniDropForeground(true)
        applyPrivacyScreenFlag()
    }

    private fun applyPrivacyScreenFlag() {
        try {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val hideRecents = prefs.getBoolean("privacy_hide_recents", false)
            activity?.runOnUiThread {
                try {
                    if (hideRecents) {
                        activity?.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
                    } else {
                        activity?.window?.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
                    }
                } catch (_: Throwable) {}
            }
        } catch (_: Throwable) {}
    }

    override fun handleOnPause() {
        super.handleOnPause()
        FloatingBubbleService.setOmniDropForeground(false)
    }

    override fun handleOnStop() {
        super.handleOnStop()
        FloatingBubbleService.setOmniDropForeground(false)
    }

    override fun handleOnDestroy() {
        super.handleOnDestroy()
        FloatingBubbleService.setOmniDropForeground(false)
    }

    override fun handleOnActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.handleOnActivityResult(requestCode, resultCode, data)
        if (requestCode == REQUEST_CODE_DELETE) {
            val call = savedDeleteCall
            savedDeleteCall = null
            if (call != null) {
                if (resultCode == Activity.RESULT_OK) {
                    for (u in savedDeletePendingUris) {
                        removeHistoryByUri(context, u)
                    }
                    cleanUpDeletedMediaUris(context, savedDeletePendingUris)
                    val totalDeleted = savedDeleteDirectCount + savedDeletePendingUris.size
                    val ret = JSObject().apply {
                        this.put("deleted", totalDeleted)
                        this.put("count", totalDeleted)
                        this.put("failed", 0)
                        this.put("cancelled", false)
                    }
                    call.resolve(ret)
                } else {
                    val ret = JSObject().apply {
                        this.put("deleted", savedDeleteDirectCount)
                        this.put("count", savedDeleteDirectCount)
                        this.put("failed", savedDeletePendingUris.size)
                        this.put("cancelled", true)
                    }
                    call.resolve(ret)
                }
            }
            savedDeletePendingUris = emptyList()
            savedDeleteDirectCount = 0
        } else if (requestCode == REQUEST_CODE_RENAME) {
            val call = savedRenameCall
            val uriStr = savedRenameUri
            val newTitle = savedRenameNewTitle ?: ""
            val newPlatform = savedRenameNewPlatform ?: "Other"
            savedRenameCall = null
            savedRenameUri = null
            savedRenameNewTitle = null
            savedRenameNewPlatform = null

            if (call != null) {
                if (resultCode == Activity.RESULT_OK && !uriStr.isNullOrBlank()) {
                    applyRenameSuccess(call, uriStr, newTitle, newPlatform)
                } else {
                    val ret = JSObject().apply {
                        this.put("success", false)
                        this.put("cancelled", true)
                    }
                    call.resolve(ret)
                }
            }
        }
    }

    private fun performMediaDelete(call: PluginCall, uriStrings: List<String>) {
        if (uriStrings.isEmpty()) {
            val ret = JSObject().apply {
                this.put("deleted", 0)
                this.put("count", 0)
                this.put("failed", 0)
                this.put("cancelled", false)
            }
            call.resolve(ret)
            return
        }

        Thread {
            var directDeleted = 0
            val deletedPrivateKeys = mutableSetOf<String>()
            val deletedNonPrivateUris = mutableListOf<String>()
            val securityExceptionUris = mutableListOf<Uri>()
            var recoverableException: android.app.RecoverableSecurityException? = null

            for (uStr in uriStrings) {
                val uri = try {
                    Uri.parse(uStr)
                } catch (_: Exception) {
                    null
                } ?: continue

                if (uri.scheme == "file") {
                    try {
                        val privFile = resolvePrivateVideoFile(context, uStr)
                        if (privFile != null && privFile.exists()) {
                            deletedPrivateKeys.add("${privFile.name}_${privFile.length()}")
                            val removed = privFile.delete()
                            if (removed || !privFile.exists()) {
                                directDeleted++
                                removeMetadataForFile(context, privFile.name, uStr)
                                removeHistoryByUri(context, uStr)
                            }
                        } else {
                            // Already removed from private storage; clean stale history/metadata
                            val fallbackName = File(uri.path ?: "").name
                            if (fallbackName.isNotBlank()) {
                                removeMetadataForFile(context, fallbackName, uStr)
                            }
                            directDeleted++
                            removeHistoryByUri(context, uStr)
                        }
                    } catch (_: Exception) {}
                    continue
                }

                try {
                    val rows = context.contentResolver.delete(uri, null, null)
                    if (rows > 0) {
                        directDeleted++
                        deletedNonPrivateUris.add(uStr)
                        removeHistoryByUri(context, uStr)
                    } else {
                        val cursor = context.contentResolver.query(uri, arrayOf(MediaStore.MediaColumns._ID), null, null, null)
                        val exists = (cursor?.count ?: 0) > 0
                        cursor?.close()
                        if (exists) {
                            securityExceptionUris.add(uri)
                        } else {
                            directDeleted++
                            deletedNonPrivateUris.add(uStr)
                            removeHistoryByUri(context, uStr)
                        }
                    }
                } catch (sec: SecurityException) {
                    if (Build.VERSION.SDK_INT == Build.VERSION_CODES.Q && sec is android.app.RecoverableSecurityException) {
                        recoverableException = sec
                    }
                    securityExceptionUris.add(uri)
                } catch (_: Exception) {}
            }

            if (deletedPrivateKeys.isNotEmpty()) {
                cleanUpDeletedMediaKeys(context, deletedPrivateKeys)
            }

            if (securityExceptionUris.isEmpty()) {
                if (deletedNonPrivateUris.isNotEmpty()) {
                    cleanUpDeletedMediaUris(context, deletedNonPrivateUris)
                }
                val ret = JSObject().apply {
                    this.put("deleted", directDeleted)
                    this.put("count", directDeleted)
                    this.put("failed", 0)
                    this.put("cancelled", false)
                }
                call.resolve(ret)
                return@Thread
            }

            activity.runOnUiThread {
                try {
                    val recSec = recoverableException
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        val pendingIntent = MediaStore.createDeleteRequest(context.contentResolver, securityExceptionUris)
                        savedDeleteCall = call
                        savedDeleteDirectCount = directDeleted
                        savedDeletePendingUris = securityExceptionUris.map { it.toString() }
                        activity.startIntentSenderForResult(
                            pendingIntent.intentSender,
                            REQUEST_CODE_DELETE,
                            null,
                            0,
                            0,
                            0
                        )
                    } else if (Build.VERSION.SDK_INT == Build.VERSION_CODES.Q && recSec != null) {
                        savedDeleteCall = call
                        savedDeleteDirectCount = directDeleted
                        savedDeletePendingUris = securityExceptionUris.map { it.toString() }
                        activity.startIntentSenderForResult(
                            recSec.userAction.actionIntent.intentSender,
                            REQUEST_CODE_DELETE,
                            null,
                            0,
                            0,
                            0
                        )
                    } else {
                        val ret = JSObject().apply {
                            this.put("deleted", directDeleted)
                            this.put("count", directDeleted)
                            this.put("failed", securityExceptionUris.size)
                            this.put("cancelled", false)
                        }
                        call.resolve(ret)
                    }
                } catch (e: Exception) {
                    val ret = JSObject().apply {
                        this.put("deleted", directDeleted)
                        this.put("count", directDeleted)
                        this.put("failed", securityExceptionUris.size)
                        this.put("cancelled", false)
                    }
                    call.resolve(ret)
                }
            }
        }.start()
    }

    private fun applyRenameSuccess(call: PluginCall, uriStr: String, newTitle: String, newPlatform: String) {
        Thread {
            try {
                val uri = Uri.parse(uriStr)
                var displayName = ""
                if (uri.scheme == "file") {
                    displayName = resolvePrivateVideoFile(context, uriStr)?.name ?: File(uri.path ?: "").name
                } else {
                    val cv = ContentValues().apply {
                        this.put(MediaStore.Video.Media.TITLE, newTitle)
                    }
                    context.contentResolver.update(uri, cv, null, null)

                    context.contentResolver.query(uri, arrayOf(MediaStore.Video.Media.DISPLAY_NAME), null, null, null)?.use { c ->
                        if (c.moveToFirst()) {
                            displayName = c.getString(0) ?: ""
                        }
                    }
                }

                val meta = (if (displayName.isNotBlank()) getMetadataForFileName(context, displayName) else null) ?: JSONObject()
                meta.put("title", newTitle)
                meta.put("platform", newPlatform)
                meta.put("fileUri", uriStr)
                if (displayName.isNotBlank()) {
                    saveVideoMetadata(context, displayName, meta)
                }

                val ret = JSObject().apply {
                    this.put("success", true)
                    this.put("title", newTitle)
                    this.put("platform", newPlatform)
                    this.put("cancelled", false)
                }
                call.resolve(ret)
            } catch (e: Exception) {
                val ret = JSObject().apply {
                    this.put("success", false)
                    this.put("cancelled", false)
                }
                call.resolve(ret)
            }
        }.start()
    }

    private fun requestWritePermissionForRename(
        call: PluginCall,
        uri: Uri,
        uriStr: String,
        newTitle: String,
        newPlatform: String,
        sec: SecurityException? = null
    ) {
        activity.runOnUiThread {
            try {
                val recSec = sec as? android.app.RecoverableSecurityException
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    val pendingIntent = MediaStore.createWriteRequest(context.contentResolver, listOf(uri))
                    savedRenameCall = call
                    savedRenameUri = uriStr
                    savedRenameNewTitle = newTitle
                    savedRenameNewPlatform = newPlatform
                    activity.startIntentSenderForResult(
                        pendingIntent.intentSender,
                        REQUEST_CODE_RENAME,
                        null,
                        0,
                        0,
                        0
                    )
                } else if (Build.VERSION.SDK_INT == Build.VERSION_CODES.Q && recSec != null) {
                    savedRenameCall = call
                    savedRenameUri = uriStr
                    savedRenameNewTitle = newTitle
                    savedRenameNewPlatform = newPlatform
                    activity.startIntentSenderForResult(
                        recSec.userAction.actionIntent.intentSender,
                        REQUEST_CODE_RENAME,
                        null,
                        0,
                        0,
                        0
                    )
                } else {
                    val ret = JSObject().apply {
                        this.put("success", false)
                        this.put("cancelled", false)
                    }
                    call.resolve(ret)
                }
            } catch (e: Exception) {
                val ret = JSObject().apply {
                    this.put("success", false)
                    this.put("cancelled", false)
                }
                call.resolve(ret)
            }
        }
    }

    fun notifyUrlReceived(url: String) {
        val ret = JSObject().apply {
            this.put("url", url)
        }
        notifyListeners("onUrlReceived", ret, true)
    }

    fun emitNativeDownloadFinished(entry: JSONObject) {
        notifyListeners("nativeDownloadFinished", jsEntryFromObj(entry), true)
    }

    fun emitLibraryChanged() {
        notifyListeners("onLibraryChanged", JSObject(), true)
    }

    private fun jsEntryFromObj(entry: JSONObject): JSObject {
        return JSObject().apply {
            this.put("id", entry.optString("id"))
            this.put("url", entry.optString("url"))
            this.put("title", entry.optString("title"))
            this.put("thumbnail", entry.optString("thumbnail"))
            this.put("uploader", entry.optString("uploader"))
            this.put("platform", entry.optString("platform"))
            this.put("quality", entry.optString("quality"))
            this.put("savedAt", entry.optLong("savedAt"))
            this.put("downloadedAt", entry.optLong("savedAt"))
            this.put("fileName", entry.optString("fileName"))
            this.put("fileUri", entry.optString("fileUri"))
        }
    }

    @PluginMethod
    fun checkDuplicate(call: PluginCall) {
        val rawUrl = call.getString("url") ?: ""
        if (rawUrl.isBlank()) {
            val ret = JSObject().apply { this.put("exists", false) }
            call.resolve(ret)
            return
        }

        Thread {
            val dup = checkDuplicateDownload(context, rawUrl)
            val res = JSObject().apply {
                if (dup != null) {
                    this.put("exists", true)
                    this.put("uri", dup.optString("fileUri", ""))
                    this.put("title", dup.optString("title", ""))
                    this.put("fileName", dup.optString("fileName", ""))
                } else {
                    this.put("exists", false)
                }
            }
            call.resolve(res)
        }.start()
    }

    @PluginMethod
    fun getNativeHistory(call: PluginCall) {
        val ctx = context.applicationContext ?: context
        Thread {
            try {
                val jsonStr = getHistoryJson(ctx)
                val jsonArray = JSONArray(jsonStr)
                val jsArray = JSArray()
                var modified = false

                for (i in 0 until jsonArray.length()) {
                    val item = jsonArray.getJSONObject(i)
                    val currentThumb = item.optString("thumbnail", "")
                    if (!isValidDataImageUri(currentThumb)) {
                        val fileUri = item.optString("fileUri", "")
                        val itemType = item.optString("type", "")
                        var repairedThumb = ""

                        if (fileUri.startsWith("file://")) {
                            val privFile = resolvePrivateVideoFile(ctx, fileUri)
                            if (privFile != null && privFile.isFile && privFile.length() > 0L) {
                                repairedThumb = extractPrivateVideoInfo(ctx, privFile).second
                            }
                        } else if (fileUri.startsWith("content://") && (itemType == "photo" || item.optString("quality") == "photo")) {
                            repairedThumb = extractPhotoThumbnailBase64(ctx, fileUri)
                        }

                        if (!isValidDataImageUri(repairedThumb)) {
                            val sanitized = sanitizeRemoteThumbnailUrl(currentThumb)
                            if (sanitized != currentThumb) {
                                item.put("thumbnail", sanitized)
                                modified = true
                            }
                        } else if (repairedThumb != currentThumb) {
                            item.put("thumbnail", repairedThumb)
                            modified = true
                        }
                    }
                    jsArray.put(jsEntryFromObj(item))
                }

                if (modified) {
                    val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    prefs.edit().putString(PREF_HISTORY_KEY, jsonArray.toString()).apply()
                }

                val res = JSObject().apply {
                    this.put("history", jsArray)
                }
                call.resolve(res)
            } catch (_: Exception) {
                val res = JSObject().apply {
                    this.put("history", JSArray())
                }
                call.resolve(res)
            }
        }.start()
    }

    @PluginMethod
    fun clearNativeHistory(call: PluginCall) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs.edit().apply {
            this.remove(PREF_HISTORY_KEY)
            this.apply()
        }
        val res = JSObject().apply {
            this.put("cleared", true)
        }
        call.resolve(res)
    }

    @PluginMethod
    fun clearMetadataCache(call: PluginCall) {
        val prefs = context.getSharedPreferences(PREFS_METADATA_NAME, Context.MODE_PRIVATE)
        prefs.edit().apply {
            this.remove(PREF_METADATA_MAP)
            this.apply()
        }
        try {
            val legacyThumbDir = java.io.File(context.cacheDir, "thumbnails")
            if (legacyThumbDir.exists()) {
                legacyThumbDir.deleteRecursively()
            }
            val videoThumbDir = java.io.File(context.cacheDir, PRIVATE_VIDEO_THUMBS_DIR_NAME)
            if (videoThumbDir.exists()) {
                videoThumbDir.deleteRecursively()
            }
        } catch (_: Throwable) {}
        val res = JSObject().apply {
            this.put("cleared", true)
        }
        call.resolve(res)
    }

    @PluginMethod
    fun saveNativeSettings(call: PluginCall) {
        val rawBackendUrl = call.getString("backendUrl") ?: ""
        val backendUrl = rawBackendUrl.trim()
        val apiKey = call.getString("apiKey") ?: ""
        val defaultQuality = call.getString("defaultQuality") ?: "best"
        val autoDownload = call.getBoolean("autoDownload", true) ?: true
        val autoDownloadOnPaste = call.getBoolean("autoDownloadOnPaste", false) ?: false
        val autoPlayNext = call.getBoolean("autoPlayNext", true) ?: true
        val repeatMode = call.getString("repeatMode") ?: "off"
        val floatingSide = call.getString("floatingSide") ?: "right"
        val floatingSize = call.getString("floatingSize") ?: "medium"
        val floatingOpacity = call.getInt("floatingOpacity", 45) ?: 45
        val floatingShowMs = call.getBoolean("floatingShowMs", true) ?: true
        val floatingAutoClear = call.getBoolean("floatingAutoClear", true) ?: true
        val floatingVibrate = call.getBoolean("floatingVibrate", true) ?: true
        val floatingHideInsideApp = call.getBoolean("floatingHideInsideApp", true) ?: true
        val autoCheckUpdates = call.getBoolean("autoCheckUpdates", true) ?: true

        // New Download, Player & Privacy prefs
        val dataSaver = call.getBoolean("dataSaver", false) ?: false
        val mobileDataPromptMb = call.getString("mobileDataPromptMb") ?: "off"
        val fallbackToBestQuality = call.getBoolean("fallbackToBestQuality", true) ?: true
        val fileNameStyle = call.getString("fileNameStyle") ?: "title_platform"
        val notifyDownloadFinish = call.getBoolean("notifyDownloadFinish", true) ?: true
        val notifyDownloadFail = call.getBoolean("notifyDownloadFail", true) ?: true
        val playerDefaultSpeed = (call.getDouble("playerDefaultSpeed", 1.0) ?: 1.0).toFloat()
        val playerDefaultFitMode = call.getString("playerDefaultFitMode") ?: "fit"
        val playerResumePlayback = call.getBoolean("playerResumePlayback", true) ?: true
        val playerKeepScreenOn = call.getBoolean("playerKeepScreenOn", true) ?: true
        val playerAutoPip = call.getBoolean("playerAutoPip", true) ?: true
        val playerGesturesEnabled = call.getBoolean("playerGesturesEnabled", true) ?: true
        val hideInRecents = call.getBoolean("hideInRecents", false) ?: false

        // Single direct backend mode: disable legacy gateway/backup failover prefs
        val backupBackendUrl = ""
        val backupApiKey = ""
        val autoSwitchToBackup = false
        val keepBackupAwake = false

        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val existingPrimaryKey = prefs.getString("api_key", "") ?: ""
        val existingBackupKey = prefs.getString(PREF_BACKUP_API_KEY, "") ?: ""
        val clearApiKey = call.getBoolean("clearApiKey", false) ?: false
        val clearBackupApiKey = call.getBoolean("clearBackupApiKey", false) ?: false

        // Never overwrite stored native API keys with empty strings on startup/UI sync unless explicitly cleared
        val effectiveApiKey = when {
            apiKey.trim().isNotBlank() -> apiKey.trim()
            clearApiKey || backendUrl.trim().isBlank() -> ""
            else -> existingPrimaryKey
        }
        val effectiveBackupApiKey = when {
            backupApiKey.trim().isNotBlank() -> backupApiKey.trim()
            clearBackupApiKey || backupBackendUrl.trim().isBlank() -> ""
            else -> existingBackupKey
        }

        prefs.edit().apply {
            this.putString(PREF_GATEWAY_URL, "")
            this.putString("backend_url", backendUrl)
            this.putString("api_key", effectiveApiKey)
            this.putString(PREF_BACKUP_URL, "")
            this.putString(PREF_BACKUP_API_KEY, effectiveBackupApiKey)
            this.putBoolean(PREF_AUTO_SWITCH_BACKUP, false)
            this.putBoolean(PREF_KEEP_BACKUP_AWAKE, false)
            this.putString(PREF_ACTIVE_SERVER, "primary")
            this.putLong(PREF_ACTIVE_SERVER_AT, 0L)
            this.putString("default_quality", defaultQuality)
            this.putBoolean("auto_download", autoDownload)
            this.putBoolean("auto_download_on_paste", autoDownloadOnPaste)
            this.putBoolean("auto_play_next", autoPlayNext)
            this.putString("repeat_mode", repeatMode)
            this.putString("floating_side", floatingSide)
            this.putBoolean("tab_is_left", floatingSide.equals("left", ignoreCase = true))
            this.putString("floating_size", floatingSize.lowercase(Locale.US))
            this.putInt("floating_opacity", floatingOpacity.coerceIn(15, 100))
            this.putBoolean("floating_show_ms", floatingShowMs)
            this.putBoolean("floating_auto_clear", floatingAutoClear)
            this.putBoolean("floating_vibrate", floatingVibrate)
            this.putBoolean("floating_hide_inside_app", floatingHideInsideApp)
            this.putBoolean("auto_check_updates", autoCheckUpdates)
            this.putBoolean("data_saver", dataSaver)
            this.putString("mobile_data_prompt_mb", mobileDataPromptMb)
            this.putBoolean("fallback_to_best", fallbackToBestQuality)
            this.putString("file_name_style", fileNameStyle)
            this.putBoolean("notify_download_finish", notifyDownloadFinish)
            this.putBoolean("notify_download_fail", notifyDownloadFail)
            this.putFloat("player_default_speed", playerDefaultSpeed)
            this.putString("player_default_fit_mode", playerDefaultFitMode)
            this.putBoolean("player_resume_playback", playerResumePlayback)
            this.putBoolean("player_keep_screen_on", playerKeepScreenOn)
            this.putBoolean("player_auto_pip", playerAutoPip)
            this.putBoolean("player_brightness_volume_gestures", playerGesturesEnabled)
            this.putBoolean("privacy_hide_recents", hideInRecents)
            this.apply()
        }

        applyPrivacyScreenFlag()

        FloatingBubbleService.instance?.updateSettings(
            backendUrl,
            effectiveApiKey,
            defaultQuality,
            autoDownload,
            floatingAutoClear,
            floatingVibrate,
            floatingHideInsideApp,
            autoCheckUpdates,
            floatingSide,
            floatingSize,
            floatingOpacity,
            backupBackendUrl,
            effectiveBackupApiKey,
            autoSwitchToBackup,
            keepBackupAwake
        )

        val syncRes = FloatingBubbleService.syncService(context)
        if (!syncRes.started && prefs.getBoolean("floating_bubble_enabled", false)) {
            android.util.Log.w(
                "OmniDropPlugin",
                syncRes.errorMessage ?: "FloatingBubbleService did not start during saveNativeSettings"
            )
        }

        val result = JSObject().apply {
            this.put("saved", true)
        }
        call.resolve(result)
    }

    @PluginMethod
    fun hasOverlayPermission(call: PluginCall) {
        val result = JSObject().apply {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                this.put("granted", Settings.canDrawOverlays(context))
            } else {
                this.put("granted", true)
            }
        }
        call.resolve(result)
    }

    @PluginMethod
    fun requestOverlayPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            if (!Settings.canDrawOverlays(context)) {
                val intent = Intent(
                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + context.packageName)
                )
                activity.startActivity(intent)
            }
        }
        val result = JSObject().apply {
            this.put("requested", true)
        }
        call.resolve(result)
    }

    @PluginMethod
    fun startBubble(call: PluginCall) {
        val ctx = context
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(ctx)) {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:" + ctx.packageName)
            ).apply {
                this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(intent)
            val res = JSObject().apply {
                this.put("status", "no_permission")
                this.put("needPermission", true)
            }
            call.resolve(res)
            return
        }

        try {
            val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().apply {
                this.putBoolean("floating_bubble_enabled", true)
                this.commit()
            }
            val syncRes = FloatingBubbleService.syncService(ctx)
            if (!syncRes.started) {
                prefs.edit().apply {
                    this.putBoolean("floating_bubble_enabled", false)
                    this.commit()
                }
                if (syncRes.needsOverlayPermission) {
                    val res = JSObject().apply {
                        this.put("status", "no_permission")
                        this.put("needPermission", true)
                    }
                    call.resolve(res)
                } else {
                    call.reject(syncRes.errorMessage ?: "Failed to start Edge Tab foreground service.")
                }
                return
            }

            val res = JSObject().apply {
                this.put("status", "running")
                this.put("needPermission", false)
            }
            call.resolve(res)
        } catch (e: Exception) {
            val detail = FloatingBubbleService.formatThrowableDiagnostic("VideoDownloaderPlugin.startBubble", e)
            android.util.Log.e("OmniDropPlugin", detail, e)
            FloatingBubbleService.recordStartupDiagnostic(ctx, "VideoDownloaderPlugin.startBubble", detail, e)
            call.reject("Failed to start Edge Tab service: ${e.message ?: "Unknown error"}")
        }
    }

    @PluginMethod
    fun isBubbleRunning(call: PluginCall) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val isRunning = FloatingBubbleService.isHealthyRunning() && prefs.getBoolean("floating_bubble_enabled", false)
        val lastError = prefs.getString(FloatingBubbleService.PREF_LAST_FLOATING_ERROR, "") ?: ""
        val res = JSObject().apply {
            this.put("running", isRunning)
            if (!isRunning && lastError.isNotBlank()) {
                this.put("lastError", lastError)
            }
        }
        call.resolve(res)
    }

    @PluginMethod
    fun testBubbleNow(call: PluginCall) {
        FloatingBubbleService.testTabNow(5000L)
        val res = JSObject().apply {
            this.put("success", true)
        }
        call.resolve(res)
    }

    @PluginMethod
    fun stopBubble(call: PluginCall) {
        val ctx = context
        val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs.edit().apply {
            this.putBoolean("floating_bubble_enabled", false)
            this.apply()
        }
        FloatingBubbleService.syncService(ctx)

        val res = JSObject().apply {
            this.put("status", "stopped")
        }
        call.resolve(res)
    }

    @PluginMethod
    fun requestAddQuickTile(call: PluginCall) {
        val ctx = context ?: activity ?: run {
            val res = JSObject().apply {
                this.put("supported", false)
                this.put("result", "manual")
            }
            call.resolve(res)
            return
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            try {
                val statusBarManager = ctx.getSystemService(StatusBarManager::class.java)
                if (statusBarManager == null) {
                    val res = JSObject().apply {
                        this.put("supported", false)
                        this.put("result", "manual")
                    }
                    call.resolve(res)
                    return
                }

                val comp = ComponentName(ctx, QuickTileService::class.java)
                val icon = Icon.createWithResource(ctx, android.R.drawable.stat_sys_download)
                val executor = Executor { command -> command.run() }
                val callback = Consumer<Int> { resultCode ->
                    val ret = JSObject().apply {
                        this.put("supported", true)
                        when (resultCode) {
                            StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ADDED -> {
                                this.put("result", "added")
                            }
                            StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ALREADY_ADDED -> {
                                this.put("result", "already_added")
                            }
                            StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_NOT_ADDED -> {
                                this.put("result", "declined")
                            }
                            else -> {
                                this.put("result", "declined")
                            }
                        }
                    }
                    call.resolve(ret)
                }

                statusBarManager.requestAddTileService(
                    comp,
                    "OmniDrop Tab",
                    icon,
                    executor,
                    callback
                )
            } catch (t: Throwable) {
                val res = JSObject().apply {
                    this.put("supported", false)
                    this.put("result", "manual")
                    this.put("error", t.message ?: "Unknown error")
                }
                call.resolve(res)
            }
        } else {
            val res = JSObject().apply {
                this.put("supported", false)
                this.put("result", "manual")
            }
            call.resolve(res)
        }
    }

    @PluginMethod
    fun getKeepAliveStatus(call: PluginCall) {
        val ctx = context ?: activity ?: run {
            call.reject("Context unavailable")
            return
        }
        val p = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val isServiceRunning = FloatingBubbleService.instance != null
        val lastPingTime = p.getLong(FloatingBubbleService.PREF_KEEP_ALIVE_LAST_TIME, 0L)
        val lastPingMs = p.getInt(FloatingBubbleService.PREF_KEEP_ALIVE_LAST_MS, -1)
        val lastPingStatus = p.getString(FloatingBubbleService.PREF_KEEP_ALIVE_LAST_STATUS, "IDLE") ?: "IDLE"
        val nextPingTime = p.getLong(FloatingBubbleService.PREF_KEEP_ALIVE_NEXT_TIME, 0L)

        val todayDateStr = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
        val savedDate = p.getString(FloatingBubbleService.PREF_KEEP_ALIVE_LAST_DATE, "") ?: ""
        val pingsToday = if (savedDate == todayDateStr) {
            p.getInt(FloatingBubbleService.PREF_KEEP_ALIVE_PINGS_TODAY, 0)
        } else {
            0
        }

        val currentMonthKey = SimpleDateFormat("yyyy-MM", Locale.US).format(Date())
        val savedMonth = p.getString(FloatingBubbleService.PREF_KEEP_ALIVE_ACTIVE_MONTH_KEY, "") ?: ""
        val totalMinutes = if (savedMonth == currentMonthKey) {
            p.getInt(FloatingBubbleService.PREF_KEEP_ALIVE_ACTIVE_MINUTES_MONTH, 0)
        } else {
            0
        }
        val estimatedHours = Math.round((totalMinutes / 60.0) * 10.0) / 10.0

        val ret = JSObject().apply {
            this.put("isRunning", isServiceRunning)
            this.put("lastPingTime", lastPingTime)
            this.put("lastPingMs", lastPingMs)
            this.put("lastPingStatus", lastPingStatus)
            this.put("nextPingTime", nextPingTime)
            this.put("pingsToday", pingsToday)
            this.put("estimatedHoursThisMonth", estimatedHours)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun showPersistentNotification(call: PluginCall) {
        val title = call.getString("title") ?: "OmniDrop Active"
        val message = call.getString("message") ?: "Tap 'Download from clipboard' anytime"
        NotificationHelper.showPersistentClipboardNotification(context, title, message)
        call.resolve()
    }

    @PluginMethod
    fun dismissPersistentNotification(call: PluginCall) {
        NotificationHelper.cancelPersistentNotification(context)
        call.resolve()
    }

    @PluginMethod
    fun showDownloadNotification(call: PluginCall) {
        val title = call.getString("title") ?: "Download Completed"
        val message = call.getString("message") ?: "Video saved to your device"
        val filePath = call.getString("filePath")
        NotificationHelper.showDownloadFinishedNotification(context, title, message, filePath)
        call.resolve()
    }

    @PluginMethod
    fun getLastSharedUrl(call: PluginCall) {
        val result = JSObject().apply {
            this.put("url", lastReceivedUrl ?: "")
        }
        lastReceivedUrl = null
        call.resolve(result)
    }

    @PluginMethod
    fun downloadAndSave(call: PluginCall) {
        val videoUrl = call.getString("url")
        val quality = call.getString("quality") ?: "best"
        val rawTitle = call.getString("title") ?: "video"
        val rawGatewayUrl = call.getString("gatewayUrl")?.trim() ?: ""
        val rawBackendUrl = call.getString("backendUrl")?.trim() ?: ""
        val backendUrl = if (rawGatewayUrl.isNotBlank()) rawGatewayUrl else rawBackendUrl
        val apiKey = call.getString("apiKey")?.trim()?.takeIf { it.isNotEmpty() }
        val backupBackendUrl = call.getString("backupBackendUrl")?.trim()?.takeIf { it.isNotEmpty() }
        val backupApiKey = call.getString("backupApiKey")?.trim()?.takeIf { it.isNotEmpty() }
        val autoSwitchToBackup = if (call.data.has("autoSwitchToBackup")) {
            call.getBoolean("autoSwitchToBackup", true)
        } else {
            null
        }
        val skipInfoPrefetch = call.getBoolean("skipInfoPrefetch", false) ?: false
        val cachedPlatform = call.getString("cachedPlatform")?.trim() ?: ""
        val cachedUploader = call.getString("cachedUploader")?.trim() ?: ""
        val cachedThumbnail = call.getString("cachedThumbnail")?.trim() ?: ""
        val cachedQualities = ArrayList<String>()
        val cqArr = call.getArray("cachedQualities")
        if (cqArr != null) {
            for (i in 0 until cqArr.length()) {
                val q = cqArr.optString(i, "").trim()
                if (q.isNotBlank()) cachedQualities.add(q)
            }
        }

        if (videoUrl.isNullOrBlank()) {
            call.reject("Missing required parameter: url")
            return
        }

        val candidatesCheck = buildCandidateServers(
            context = context,
            primaryOverride = backendUrl,
            primaryKeyOverride = apiKey,
            backupOverride = backupBackendUrl,
            backupApiKeyOverride = backupApiKey,
            autoSwitchOverride = autoSwitchToBackup
        )

        if (candidatesCheck.isEmpty()) {
            call.reject("Please configure your Render Backend URL in Settings before downloading on mobile.")
            return
        }

        val normalizedUrl = normalizeUrl(videoUrl)

        // In-flight download lock: prevent 2 concurrent downloads of the same link
        if (inFlightDownloads.putIfAbsent(normalizedUrl, true) != null) {
            call.reject("Download already in progress for this video link.")
            return
        }

        executeDownloadPipeline(
            normalizedUrl = normalizedUrl,
            quality = quality,
            rawTitle = rawTitle,
            rawBackendUrl = backendUrl,
            apiKey = apiKey,
            callToResolve = call,
            backupBackendUrlOverride = backupBackendUrl,
            backupApiKeyOverride = backupApiKey,
            autoSwitchOverride = autoSwitchToBackup,
            skipInfoPrefetch = skipInfoPrefetch,
            cachedPlatform = cachedPlatform,
            cachedUploader = cachedUploader,
            cachedThumbnail = cachedThumbnail,
            cachedQualities = cachedQualities
        )
    }

    @PluginMethod
    fun cancelDownload(call: PluginCall) {
        val rawUrl = call.getString("url")?.trim()
        val cancelled = cancelActiveDownload(context.applicationContext ?: context, rawUrl)
        call.resolve(JSObject().apply { this.put("cancelled", cancelled) })
    }

    private fun executeDownloadPipeline(
        normalizedUrl: String,
        quality: String,
        rawTitle: String,
        rawBackendUrl: String,
        apiKey: String?,
        callToResolve: PluginCall? = null,
        backupBackendUrlOverride: String? = null,
        backupApiKeyOverride: String? = null,
        autoSwitchOverride: Boolean? = null,
        skipInfoPrefetch: Boolean = false,
        cachedPlatform: String = "",
        cachedUploader: String = "",
        cachedThumbnail: String = "",
        cachedQualities: List<String> = emptyList()
    ) {
        runDownloadPipeline(
            appContext = context.applicationContext,
            normalizedUrl = normalizedUrl,
            quality = quality,
            rawTitle = rawTitle,
            rawBackendUrl = rawBackendUrl,
            apiKey = apiKey,
            callToResolve = callToResolve,
            backupBackendUrlOverride = backupBackendUrlOverride,
            backupApiKeyOverride = backupApiKeyOverride,
            autoSwitchOverride = autoSwitchOverride,
            skipInfoPrefetch = skipInfoPrefetch,
            cachedPlatform = cachedPlatform,
            cachedUploader = cachedUploader,
            cachedThumbnail = cachedThumbnail,
            cachedQualities = cachedQualities,
            onFinishedCallback = null
        )
    }

    private fun reportProgress(percent: Int, statusText: String, speedMb: Double = 0.0) {
        val progressObj = JSObject().apply {
            this.put("percent", percent)
            this.put("statusText", statusText)
            this.put("speedMb", speedMb)
        }
        notifyListeners("onDownloadProgress", progressObj, true)
    }

    @PluginMethod
    fun hasVideoPermission(call: PluginCall) {
        val granted = if (Build.VERSION.SDK_INT >= 33) {
            val video = androidx.core.content.ContextCompat.checkSelfPermission(context, "android.permission.READ_MEDIA_VIDEO") == android.content.pm.PackageManager.PERMISSION_GRANTED
            val images = androidx.core.content.ContextCompat.checkSelfPermission(context, "android.permission.READ_MEDIA_IMAGES") == android.content.pm.PackageManager.PERMISSION_GRANTED
            video && images
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            androidx.core.content.ContextCompat.checkSelfPermission(context, android.Manifest.permission.READ_EXTERNAL_STORAGE) == android.content.pm.PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
        val res = JSObject().apply {
            this.put("granted", granted)
        }
        call.resolve(res)
    }

    @PluginMethod
    fun requestVideoPermission(call: PluginCall) {
        val perms = if (Build.VERSION.SDK_INT >= 33) {
            arrayOf("android.permission.READ_MEDIA_VIDEO", "android.permission.READ_MEDIA_IMAGES")
        } else {
            arrayOf(android.Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val missing = perms.filter {
                ContextCompat.checkSelfPermission(context, it) != PackageManager.PERMISSION_GRANTED
            }
            if (missing.isNotEmpty()) {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val alreadyAsked = prefs.getBoolean("asked_media_permissions", false)
                val act = activity
                val shouldShow = act != null && missing.any { ActivityCompat.shouldShowRequestPermissionRationale(act, it) }
                if (!alreadyAsked || shouldShow) {
                    prefs.edit().putBoolean("asked_media_permissions", true).apply()
                    if (act != null) {
                        ActivityCompat.requestPermissions(act, perms, 992)
                    }
                } else {
                    try {
                        val intent = Intent(
                            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:" + context.packageName)
                        ).apply {
                            this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        context.startActivity(intent)
                    } catch (_: Throwable) {}
                }
            }
        }
        val res = JSObject().apply {
            this.put("requested", true)
        }
        call.resolve(res)
    }

    @PluginMethod
    fun getVideoLibrary(call: PluginCall) {
        Thread {
            try {
                val allMeta = getAllMetadata(context)
                val metaByUri = HashMap<String, JSONObject>()
                val metaByName = HashMap<String, JSONObject>()

                val keys = allMeta.keys()
                while (keys.hasNext()) {
                    val fn = keys.next()
                    val item = allMeta.getJSONObject(fn)
                    val uri = item.optString("fileUri")
                    if (uri.isNotBlank()) metaByUri[uri] = item
                    metaByName[fn] = item
                }

                val videosDir = getPrivateVideosDir(context)
                val videoFiles = (videosDir.listFiles() ?: emptyArray())
                    .filter { f ->
                        f.isFile &&
                            !f.name.startsWith(".part_") &&
                            f.length() > 0L
                    }
                    .sortedByDescending { f ->
                        val fUri = Uri.fromFile(f).toString()
                        val meta = metaByUri[fUri] ?: metaByName[f.name]
                        meta?.optLong("downloadTime", 0L)?.takeIf { it > 0L } ?: f.lastModified()
                    }

                val videosArray = JSArray()
                for (file in videoFiles) {
                    val fileUri = Uri.fromFile(file)
                    val uriStr = fileUri.toString()
                    val displayName = file.name
                    val sizeBytes = file.length()
                    val metaEntry = metaByUri[uriStr] ?: metaByName[displayName]
                    val dateAddedMs = metaEntry?.optLong("downloadTime", 0L)?.takeIf { it > 0L } ?: file.lastModified()

                    // Order of platform determination:
                    // 1. Saved metadata
                    var platform = metaEntry?.optString("platform", "")?.trim() ?: ""
                    if (platform.equals("video", ignoreCase = true)) platform = ""

                    // 2. [platform] tag in filename
                    if (platform.isBlank()) {
                        val tagMatch = "\\[([^\\]]+)\\]".toRegex().find(displayName)
                        if (tagMatch != null) {
                            val tag = tagMatch.groupValues[1].trim()
                            if (!tag.equals("video", ignoreCase = true) && tag.isNotBlank()) {
                                platform = when (tag.lowercase()) {
                                    "tiktok" -> "TikTok"
                                    "youtube" -> "YouTube"
                                    "instagram" -> "Instagram"
                                    "facebook" -> "Facebook"
                                    else -> tag
                                }
                            }
                        }
                    }

                    // 3. Guess from sourceUrl domain
                    if (platform.isBlank()) {
                        val sourceUrl = metaEntry?.optString("sourceUrl", "") ?: ""
                        if (sourceUrl.isNotBlank()) {
                            val guessed = detectPlatformName(sourceUrl)
                            if (guessed != "Other") platform = guessed
                        }
                    }

                    // 4. "Other"
                    if (platform.isBlank() || platform.equals("video", ignoreCase = true)) {
                        platform = "Other"
                    }

                    // Title resolution: saved metadata -> clean filename
                    var title = metaEntry?.optString("title", "")?.trim() ?: ""
                    if (title.isBlank()) {
                        val base = displayName.substringBeforeLast(".")
                        val clean = base.replace("\\[[^\\]]+\\]".toRegex(), "").replace("_", " ").trim()
                        title = if (clean.isNotBlank()) clean else displayName
                    }

                    val (durationMs, extractedThumb) = extractPrivateVideoInfo(context, file)
                    var thumbBase64 = extractedThumb
                    if (!isValidDataImageUri(thumbBase64) && metaEntry != null) {
                        val fallbackMetaThumb = metaEntry.optString("thumbnail", metaEntry.optString("thumbnailUrl", ""))
                        thumbBase64 = if (isValidDataImageUri(fallbackMetaThumb)) {
                            fallbackMetaThumb
                        } else {
                            sanitizeRemoteThumbnailUrl(fallbackMetaThumb)
                        }
                    }

                    val vObj = JSObject().apply {
                        this.put("id", uriStr)
                        this.put("uri", uriStr)
                        this.put("title", title)
                        this.put("platform", platform)
                        this.put("size", sizeBytes)
                        this.put("durationMs", durationMs)
                        this.put("dateAdded", dateAddedMs)
                        this.put("thumbnail", thumbBase64)
                        this.put("fileName", displayName)
                        if (metaEntry != null) {
                            this.put("sourceUrl", metaEntry.optString("sourceUrl", ""))
                        }
                    }
                    videosArray.put(vObj)
                }

                val ret = JSObject().apply {
                    this.put("videos", videosArray)
                }
                call.resolve(ret)
            } catch (e: Exception) {
                call.reject("Failed to query private video library: ${e.message ?: "Unknown error"}")
            }
        }.start()
    }

    @PluginMethod
    fun saveVideoToPhone(call: PluginCall) {
        val uriStr = call.getString("uri") ?: ""
        val reqTitle = call.getString("title")?.trim() ?: ""
        val reqFileName = call.getString("fileName")?.trim() ?: ""

        if (uriStr.isBlank()) {
            call.reject("Missing required parameter: uri")
            return
        }

        Thread {
            var inputStream: InputStream? = null
            var outputStream: OutputStream? = null
            var outUri: Uri? = null
            try {
                val srcUri = Uri.parse(uriStr)
                val privFile = if (srcUri.scheme == "file") resolvePrivateVideoFile(context, uriStr) else null

                if (srcUri.scheme == "file" && (privFile == null || !privFile.exists())) {
                    call.reject("Video file could not be found in OmniDrop storage.")
                    return@Thread
                }

                val baseName = when {
                    reqFileName.isNotBlank() -> reqFileName
                    privFile != null -> privFile.name
                    reqTitle.isNotBlank() -> "$reqTitle.mp4"
                    else -> "OmniDrop_Video_${System.currentTimeMillis()}.mp4"
                }.replace("[\\\\/:*?\"<>|\\r\\n]".toRegex(), "_").trim().let { name ->
                    if (name.endsWith(".mp4", ignoreCase = true) ||
                        name.endsWith(".mkv", ignoreCase = true) ||
                        name.endsWith(".webm", ignoreCase = true) ||
                        name.endsWith(".mov", ignoreCase = true)
                    ) name else "$name.mp4"
                }

                val resolver = context.contentResolver
                val contentValues = ContentValues().apply {
                    this.put(MediaStore.Video.Media.DISPLAY_NAME, baseName)
                    this.put(MediaStore.Video.Media.MIME_TYPE, "video/mp4")
                    if (reqTitle.isNotBlank()) {
                        this.put(MediaStore.Video.Media.TITLE, reqTitle)
                    }
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        this.put(MediaStore.Video.Media.RELATIVE_PATH, "Movies/OmniDrop")
                        this.put(MediaStore.Video.Media.IS_PENDING, 1)
                    }
                }

                val collectionUri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                } else {
                    MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                }

                outUri = resolver.insert(collectionUri, contentValues)
                    ?: throw IOException("Failed to create video entry in phone storage")

                inputStream = if (privFile != null) {
                    java.io.FileInputStream(privFile)
                } else {
                    resolver.openInputStream(srcUri)
                        ?: throw IOException("Cannot read source video file")
                }

                outputStream = resolver.openOutputStream(outUri)
                    ?: throw IOException("Cannot write video to phone storage")

                val buffer = ByteArray(16384)
                var read: Int
                while (inputStream.read(buffer).also { read = it } != -1) {
                    outputStream.write(buffer, 0, read)
                }
                outputStream.flush()
                outputStream.close()
                outputStream = null
                inputStream.close()
                inputStream = null

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val updateVals = ContentValues().apply {
                        this.put(MediaStore.Video.Media.IS_PENDING, 0)
                    }
                    resolver.update(outUri, updateVals, null, null)
                }

                val ret = JSObject().apply {
                    this.put("saved", true)
                    this.put("uri", outUri.toString())
                    this.put("fileName", baseName)
                    this.put("relativePath", "Movies/OmniDrop")
                }
                call.resolve(ret)
            } catch (t: Throwable) {
                if (outUri != null) {
                    try { context.contentResolver.delete(outUri, null, null) } catch (_: Throwable) {}
                }
                call.reject("Failed to save video to phone: ${t.message ?: "Unknown error"}")
            } finally {
                try { inputStream?.close() } catch (_: Throwable) {}
                try { outputStream?.close() } catch (_: Throwable) {}
            }
        }.start()
    }

    @PluginMethod
    fun deleteVideo(call: PluginCall) {
        val urisArray = call.getArray("uris")
        val singleUri = call.getString("uri")
        val targetUris = mutableListOf<String>()

        if (urisArray != null) {
            for (i in 0 until urisArray.length()) {
                val u = urisArray.optString(i)
                if (!u.isNullOrBlank()) targetUris.add(u)
            }
        } else if (!singleUri.isNullOrBlank()) {
            targetUris.add(singleUri)
        }

        if (targetUris.isEmpty()) {
            call.reject("Missing required parameter: uri")
            return
        }
        performMediaDelete(call, targetUris)
    }

    @PluginMethod
    fun renameVideo(call: PluginCall) {
        val uriStr = call.getString("uri") ?: ""
        val newTitle = call.getString("newTitle")?.trim() ?: ""
        val newPlatform = call.getString("newPlatform")?.trim() ?: "Other"

        if (uriStr.isBlank() || newTitle.isBlank()) {
            call.reject("Missing required parameters: uri or newTitle")
            return
        }

        Thread {
            try {
                val uri = Uri.parse(uriStr)
                if (uri.scheme == "file") {
                    val privFile = resolvePrivateVideoFile(context, uriStr)
                    if (privFile == null || !privFile.exists()) {
                        call.reject("Video file not found in OmniDrop storage.")
                        return@Thread
                    }
                    applyRenameSuccess(call, uriStr, newTitle, newPlatform)
                    return@Thread
                }
                val cv = ContentValues().apply {
                    this.put(MediaStore.Video.Media.TITLE, newTitle)
                }
                val updated = context.contentResolver.update(uri, cv, null, null)
                if (updated > 0) {
                    applyRenameSuccess(call, uriStr, newTitle, newPlatform)
                } else {
                    requestWritePermissionForRename(call, uri, uriStr, newTitle, newPlatform)
                }
            } catch (sec: SecurityException) {
                requestWritePermissionForRename(call, Uri.parse(uriStr), uriStr, newTitle, newPlatform, sec)
            } catch (e: Exception) {
                call.reject("Failed to rename video: ${e.message ?: "Unknown error"}")
            }
        }.start()
    }

    @PluginMethod
    fun playVideo(call: PluginCall) {
        val uriStr = call.getString("uri")
        val title = call.getString("title") ?: "OmniDrop Video"
        val initialIndex = call.getInt("initialIndex", 0) ?: 0
        val playlistArray = call.getArray("playlist")

        if (uriStr.isNullOrBlank()) {
            call.reject("Missing required parameter: uri")
            return
        }
        try {
            val list = mutableListOf<VideoPlayerActivity.PlaylistItem>()
            if (playlistArray != null) {
                for (i in 0 until playlistArray.length()) {
                    val obj = playlistArray.optJSONObject(i)
                    if (obj != null) {
                        val u = obj.optString("uri", "")
                        val t = obj.optString("title", "Video ${i + 1}")
                        val p = obj.optString("platform", "Other")
                        val fn = obj.optString("fileName", "")
                        val sz = obj.optLong("size", 0L)
                        if (u.isNotBlank()) {
                            list.add(VideoPlayerActivity.PlaylistItem(u, t, p, if (fn.isNotBlank()) fn else null, sz))
                        }
                    }
                }
            }
            if (list.isEmpty()) {
                list.add(VideoPlayerActivity.PlaylistItem(uriStr, title, "Other", null, 0L))
            }

            // In-memory playlist holder to prevent TransactionTooLargeException
            VideoPlayerActivity.setPlaylist(list)

            val intent = Intent(context, VideoPlayerActivity::class.java).apply {
                this.action = Intent.ACTION_VIEW
                this.data = Uri.parse(uriStr)
                this.putExtra("video_title", title)
                this.putExtra("current_index", initialIndex)
                this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            context.startActivity(intent)
            val ret = JSObject().apply {
                this.put("started", true)
            }
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("Failed to launch VideoPlayerActivity: ${e.message ?: "Unknown error"}")
        }
    }

    @PluginMethod
    fun shareVideo(call: PluginCall) {
        val uriStr = call.getString("uri")
        val title = call.getString("title") ?: "OmniDrop Video"
        if (uriStr.isNullOrBlank()) {
            call.reject("Missing required parameter: uri")
            return
        }
        try {
            val parsedUri = Uri.parse(uriStr)
            val shareUri = if (parsedUri.scheme == "file") {
                val privFile = resolvePrivateVideoFile(context, uriStr)
                    ?: parsedUri.path?.let { File(it) }
                    ?: throw IOException("Video file not found")
                val authority = "${context.packageName}.fileprovider"
                androidx.core.content.FileProvider.getUriForFile(context, authority, privFile)
            } else {
                parsedUri
            }
            val shareIntent = Intent(Intent.ACTION_SEND).apply {
                this.type = "video/*"
                this.putExtra(Intent.EXTRA_STREAM, shareUri)
                this.putExtra(Intent.EXTRA_SUBJECT, title)
                this.clipData = android.content.ClipData.newRawUri("video", shareUri)
                this.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val chooser = Intent.createChooser(shareIntent, "Share video").apply {
                this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            context.startActivity(chooser)
            val ret = JSObject().apply {
                this.put("shared", true)
            }
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("Failed to share video: ${e.message ?: "Unknown error"}")
        }
    }

    @PluginMethod
    fun getPhotoLibrary(call: PluginCall) {
        Thread {
            try {
                val allMeta = getAllMetadata(context)
                val metaByUri = HashMap<String, JSONObject>()
                val metaByName = HashMap<String, JSONObject>()

                val keys = allMeta.keys()
                while (keys.hasNext()) {
                    val fn = keys.next()
                    val item = allMeta.getJSONObject(fn)
                    val uri = item.optString("fileUri")
                    if (uri.isNotBlank()) metaByUri[uri] = item
                    metaByName[fn] = item
                }

                val collectionUri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL)
                } else {
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                }

                val projectionList = mutableListOf(
                    MediaStore.Images.Media._ID,
                    MediaStore.Images.Media.DISPLAY_NAME,
                    MediaStore.Images.Media.SIZE,
                    MediaStore.Images.Media.DATE_ADDED,
                    MediaStore.Images.Media.WIDTH,
                    MediaStore.Images.Media.HEIGHT
                )
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    projectionList.add(MediaStore.Images.Media.RELATIVE_PATH)
                }
                projectionList.add(MediaStore.Images.Media.DATA)

                val projection = projectionList.toTypedArray()
                val selection = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    "${MediaStore.Images.Media.RELATIVE_PATH} LIKE ? OR ${MediaStore.Images.Media.DATA} LIKE ?"
                } else {
                    "${MediaStore.Images.Media.DATA} LIKE ?"
                }
                val selectionArgs = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    arrayOf("%Pictures/OmniDrop%", "%/Pictures/OmniDrop/%")
                } else {
                    arrayOf("%/Pictures/OmniDrop/%")
                }
                val sortOrder = "${MediaStore.Images.Media.DATE_ADDED} DESC"

                val photosArray = JSArray()
                val cursor = context.contentResolver.query(collectionUri, projection, selection, selectionArgs, sortOrder)

                cursor?.use { c ->
                    val idCol = c.getColumnIndexOrThrow(MediaStore.Images.Media._ID)
                    val nameCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.DISPLAY_NAME)
                    val sizeCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.SIZE)
                    val dateCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.DATE_ADDED)
                    val widthCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.WIDTH)
                    val heightCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.HEIGHT)

                    while (c.moveToNext()) {
                        val idVal = c.getLong(idCol)
                        val displayName = c.getString(nameCol) ?: "photo.jpg"
                        val sizeBytes = c.getLong(sizeCol)
                        val dateAddedSec = c.getLong(dateCol)
                        val dateAddedMs = dateAddedSec * 1000L
                        val width = c.getInt(widthCol)
                        val height = c.getInt(heightCol)

                        val contentUri = ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, idVal)
                        val uriStr = contentUri.toString()

                        // Post title extraction:
                        // Strip " [TikTok photos]" tag and trailing numbers "_01"
                        val baseName = displayName.substringBeforeLast(".")
                        var extractedPostTitle = baseName
                            .replace("\\[TikTok photos\\]".toRegex(RegexOption.IGNORE_CASE), "")
                            .replace("_\\d+$".toRegex(), "")
                            .trim()
                        if (extractedPostTitle.isBlank()) extractedPostTitle = displayName

                        val metaEntry = metaByUri[uriStr] ?: metaByName[displayName] ?: metaByName["$extractedPostTitle [TikTok photos]"]
                        val postTitle = metaEntry?.optString("title", "")?.takeIf { it.isNotBlank() } ?: extractedPostTitle
                        val platform = metaEntry?.optString("platform", "TikTok")?.takeIf { it.isNotBlank() } ?: "TikTok"
                        val sourceUrl = metaEntry?.optString("sourceUrl", "") ?: ""

                        val thumbBase64 = extractPhotoThumbnailBase64(context, uriStr)

                        val pObj = JSObject().apply {
                            this.put("id", idVal.toString())
                            this.put("uri", uriStr)
                            this.put("fileName", displayName)
                            this.put("size", sizeBytes)
                            this.put("dateAdded", dateAddedMs)
                            this.put("width", width)
                            this.put("height", height)
                            this.put("postTitle", postTitle)
                            this.put("thumbnail", thumbBase64)
                            this.put("platform", platform)
                            this.put("sourceUrl", sourceUrl)
                        }
                        photosArray.put(pObj)
                    }
                }

                val ret = JSObject().apply {
                    this.put("photos", photosArray)
                }
                call.resolve(ret)
            } catch (e: Exception) {
                call.reject("Failed to query photo library: ${e.message ?: "Unknown error"}")
            }
        }.start()
    }

    @PluginMethod
    fun deletePhotos(call: PluginCall) {
        val urisArray = call.getArray("uris")
        val singleUri = call.getString("uri")
        val targetUris = mutableListOf<String>()

        if (urisArray != null) {
            for (i in 0 until urisArray.length()) {
                val u = urisArray.optString(i)
                if (!u.isNullOrBlank()) targetUris.add(u)
            }
        } else if (!singleUri.isNullOrBlank()) {
            targetUris.add(singleUri)
        }

        if (targetUris.isEmpty()) {
            call.reject("Missing required parameter: uris")
            return
        }

        performMediaDelete(call, targetUris)
    }

    @PluginMethod
    fun openPhotoViewer(call: PluginCall) {
        val urisArray = call.getArray("uris")
        val initialIndex = call.getInt("index", 0) ?: 0
        val postTitle = call.getString("postTitle") ?: "OmniDrop Photos"

        val uriList = ArrayList<String>()
        if (urisArray != null) {
            for (i in 0 until urisArray.length()) {
                val u = urisArray.optString(i)
                if (!u.isNullOrBlank()) uriList.add(u)
            }
        }
        val singleUri = call.getString("uri")
        if (uriList.isEmpty() && !singleUri.isNullOrBlank()) {
            uriList.add(singleUri)
        }

        if (uriList.isEmpty()) {
            call.reject("Missing required parameter: uris")
            return
        }

        try {
            val intent = Intent(context, PhotoViewerActivity::class.java).apply {
                this.action = Intent.ACTION_VIEW
                this.putStringArrayListExtra("photo_uris", uriList)
                this.putExtra("initial_index", initialIndex)
                this.putExtra("post_title", postTitle)
                this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            context.startActivity(intent)
            val ret = JSObject().apply {
                this.put("started", true)
            }
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("Failed to launch PhotoViewerActivity: ${e.message ?: "Unknown error"}")
        }
    }

    @PluginMethod
    fun getAppVersion(call: PluginCall) {
        try {
            val pInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.packageManager.getPackageInfo(context.packageName, android.content.pm.PackageManager.PackageInfoFlags.of(0L))
            } else {
                @Suppress("DEPRECATION")
                context.packageManager.getPackageInfo(context.packageName, 0)
            }
            val versionName = pInfo.versionName ?: "1.0.0"
            val versionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                pInfo.longVersionCode.toInt()
            } else {
                @Suppress("DEPRECATION")
                pInfo.versionCode
            }
            val ret = JSObject().apply {
                this.put("versionName", versionName)
                this.put("versionCode", versionCode)
            }
            call.resolve(ret)
        } catch (e: Exception) {
            val ret = JSObject().apply {
                this.put("versionName", "1.0.0")
                this.put("versionCode", 1)
            }
            call.resolve(ret)
        }
    }

    @PluginMethod
    fun downloadAndInstallUpdate(call: PluginCall) {
        val downloadUrl = call.getString("url") ?: ""
        val expectedSize = call.getLong("size") ?: (call.getInt("size")?.toLong() ?: 0L)

        if (downloadUrl.isBlank()) {
            call.reject("Missing required parameter: url")
            return
        }

        Thread {
            var connection: HttpURLConnection? = null
            var inputStream: InputStream? = null
            var outputStream: OutputStream? = null
            var streamSucceeded = false

            try {
                val updatesDir = File(context.cacheDir, "updates")
                if (!updatesDir.exists()) {
                    updatesDir.mkdirs()
                }
                val apkFile = File(updatesDir, "OmniDrop.apk")

                // If file already exists with exact size, skip re-download
                val alreadyDownloaded = apkFile.exists() && (expectedSize > 0 && apkFile.length() == expectedSize)

                if (!alreadyDownloaded) {
                    if (apkFile.exists()) {
                        apkFile.delete()
                    }

                    var currentUrl: String = downloadUrl
                    var redirectCount = 0
                    val maxRedirects = 6
                    var okResp: HttpResponseData? = null
                    val updateHeaders = mapOf(
                        "User-Agent" to "OmniDrop-Android",
                        "Accept" to "application/octet-stream"
                    )

                    while (redirectCount < maxRedirects) {
                        val resp = httpRequest(
                            context = context,
                            method = "GET",
                            url = currentUrl,
                            headers = updateHeaders,
                            connectTimeoutMs = 15000,
                            readTimeoutMs = 30000,
                            streamBody = true,
                            followRedirects = false,
                            connectionRefCallback = { connection = it }
                        )
                        val code = resp.statusCode
                        if (code == HttpURLConnection.HTTP_MOVED_PERM ||
                            code == HttpURLConnection.HTTP_MOVED_TEMP ||
                            code == HttpURLConnection.HTTP_SEE_OTHER ||
                            code == 307 || code == 308) {
                            val location = resp.locationHeader ?: resp.headers["location"] ?: ""
                            if (location.isBlank()) {
                                throw IOException("Redirect with empty Location header")
                            }
                            currentUrl = if (location.startsWith("http")) location else URL(URL(currentUrl), location).toString()
                            redirectCount++
                        } else if (code in 200..299 && resp.inputStream != null) {
                            okResp = resp
                            break
                        } else {
                            throw IOException(resp.friendlyError.ifBlank { "HTTP error $code from update server" })
                        }
                    }

                    val finalResp = okResp ?: throw IOException("Update download failed after redirects")
                    val serverContentLength = finalResp.contentLength
                    val totalBytes = if (expectedSize > 0) expectedSize else (if (serverContentLength > 0) serverContentLength else 0L)

                    val dlStream = finalResp.inputStream ?: throw IOException("Empty response stream from update server")
                    inputStream = dlStream
                    outputStream = java.io.FileOutputStream(apkFile)

                    val buffer = ByteArray(8192)
                    var bytesDownloaded = 0L
                    var bytesRead: Int
                    var lastReportPercent = -1

                    while (dlStream.read(buffer).also { bytesRead = it } != -1) {
                        outputStream.write(buffer, 0, bytesRead)
                        bytesDownloaded += bytesRead

                        val percent = if (totalBytes > 0) {
                            ((bytesDownloaded * 100) / totalBytes).toInt().coerceIn(0, 100)
                        } else {
                            0
                        }

                        if (percent != lastReportPercent || bytesDownloaded == totalBytes) {
                            lastReportPercent = percent
                            val mbDownloaded = bytesDownloaded / (1024.0 * 1024.0)
                            val mbTotal = totalBytes / (1024.0 * 1024.0)
                            val formattedMb = if (totalBytes > 0) {
                                String.format(Locale.US, "%.1f / %.1f MB", mbDownloaded, mbTotal)
                            } else {
                                String.format(Locale.US, "%.1f MB", mbDownloaded)
                            }

                            val progressObj = JSObject().apply {
                                this.put("percent", percent)
                                this.put("bytesDownloaded", bytesDownloaded)
                                this.put("totalBytes", totalBytes)
                                this.put("formattedMb", formattedMb)
                            }
                            notifyListeners("updateProgress", progressObj, true)
                        }
                    }

                    outputStream.flush()
                    streamSucceeded = true
                }

                // Check final file size
                val finalLength = apkFile.length()
                if (expectedSize > 0 && finalLength != expectedSize) {
                    apkFile.delete()
                    throw IOException("Download incomplete: file size ($finalLength) does not match expected size ($expectedSize)")
                } else if (finalLength < 1000) {
                    apkFile.delete()
                    throw IOException("Downloaded APK file is corrupted or too small ($finalLength bytes)")
                }

                // Final 100% progress report
                val mbFinal = finalLength / (1024.0 * 1024.0)
                val finalProgress = JSObject().apply {
                    this.put("percent", 100)
                    this.put("bytesDownloaded", finalLength)
                    this.put("totalBytes", finalLength)
                    this.put("formattedMb", String.format(Locale.US, "%.1f / %.1f MB", mbFinal, mbFinal))
                }
                notifyListeners("updateProgress", finalProgress, true)

                // Check install permission (API 26+)
                val canInstall = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.packageManager.canRequestPackageInstalls()
                } else {
                    true
                }

                if (!canInstall) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        val manageIntent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                            this.setData(Uri.parse("package:${context.packageName}"))
                            this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        activity.startActivity(manageIntent)
                    }
                    val ret = JSObject().apply {
                        this.put("started", false)
                        this.put("needPermission", true)
                        this.put("message", "Turn on Allow from this source, then come back and tap Install again")
                    }
                    call.resolve(ret)
                    return@Thread
                }

                // Trigger package installer through FileProvider
                val authority = "${context.packageName}.fileprovider"
                val apkUri = androidx.core.content.FileProvider.getUriForFile(context, authority, apkFile)

                val installIntent = Intent(Intent.ACTION_VIEW).apply {
                    this.setDataAndType(apkUri, "application/vnd.android.package-archive")
                    this.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                activity.startActivity(installIntent)

                val ret = JSObject().apply {
                    this.put("started", true)
                    this.put("needPermission", false)
                }
                call.resolve(ret)
            } catch (t: Throwable) {
                call.reject("Update install failed: ${t.message ?: "Unknown error"}")
            } finally {
                try { inputStream?.close() } catch (_: Exception) {}
                try { outputStream?.close() } catch (_: Exception) {}
                if (!streamSucceeded) {
                    try { connection?.disconnect() } catch (_: Throwable) {}
                }
            }
        }.start()
    }

    @PluginMethod
    fun getLastCrash(call: PluginCall) {
        try {
            val file = File(context.filesDir, "last_crash.txt")
            val text = if (file.exists()) file.readText(Charsets.UTF_8) else ""
            val ret = JSObject().apply {
                this.put("crash", text)
            }
            call.resolve(ret)
        } catch (e: Exception) {
            val ret = JSObject().apply {
                this.put("crash", "")
            }
            call.resolve(ret)
        }
    }

    @PluginMethod
    fun clearLastCrash(call: PluginCall) {
        try {
            val file = File(context.filesDir, "last_crash.txt")
            if (file.exists()) {
                file.delete()
            }
            val ret = JSObject().apply {
                this.put("cleared", true)
            }
            call.resolve(ret)
        } catch (e: Exception) {
            val ret = JSObject().apply {
                this.put("cleared", false)
            }
            call.resolve(ret)
        }
    }

    @PluginMethod
    fun getNetworkLog(call: PluginCall) {
        try {
            val text = synchronized(networkLogLock) {
                val file = File(context.filesDir, NETWORK_LOG_FILE)
                if (file.exists()) file.readText(Charsets.UTF_8).trim() else ""
            }
            val ret = JSObject().apply {
                this.put("log", text)
            }
            call.resolve(ret)
        } catch (_: Throwable) {
            val ret = JSObject().apply {
                this.put("log", "")
            }
            call.resolve(ret)
        }
    }

    @PluginMethod
    fun clearNetworkLog(call: PluginCall) {
        try {
            synchronized(networkLogLock) {
                val file = File(context.filesDir, NETWORK_LOG_FILE)
                if (file.exists()) {
                    file.delete()
                }
            }
            val ret = JSObject().apply {
                this.put("cleared", true)
            }
            call.resolve(ret)
        } catch (_: Throwable) {
            val ret = JSObject().apply {
                this.put("cleared", false)
            }
            call.resolve(ret)
        }
    }

    // ==================== FAILED LINKS PLUGIN METHODS ====================
    @PluginMethod
    fun getFailedLinks(call: PluginCall) {
        val arr = getFailedLinksArray(context)
        val ret = JSObject().apply {
            val jsArr = JSArray()
            for (i in 0 until arr.length()) {
                val item = arr.getJSONObject(i)
                val obj = JSObject().apply {
                    this.put("id", item.optString("id"))
                    this.put("url", item.optString("url"))
                    this.put("platform", item.optString("platform"))
                    this.put("title", item.optString("title"))
                    this.put("reason", item.optString("reason"))
                    this.put("failedAt", item.optLong("failedAt"))
                    this.put("attempts", item.optInt("attempts", 1))
                }
                jsArr.put(obj)
            }
            this.put("failedLinks", jsArr)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun removeFailedLink(call: PluginCall) {
        val id = call.getString("id")
        if (id.isNullOrBlank()) {
            call.reject("Missing required parameter: id")
            return
        }
        val removed = removeFailedLinkById(context, id)
        val ret = JSObject().apply {
            this.put("removed", removed)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun clearFailedLinks(call: PluginCall) {
        clearFailedLinks(context)
        val ret = JSObject().apply {
            this.put("cleared", true)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun retryFailedLink(call: PluginCall) {
        val id = call.getString("id")
        if (id.isNullOrBlank()) {
            call.reject("Missing required parameter: id")
            return
        }
        val arr = getFailedLinksArray(context)
        var targetUrl: String? = null
        var targetTitle: String? = null
        for (i in 0 until arr.length()) {
            val item = arr.getJSONObject(i)
            if (item.optString("id") == id) {
                targetUrl = item.optString("url")
                targetTitle = item.optString("title")
                break
            }
        }
        if (targetUrl.isNullOrBlank()) {
            call.reject("Failed link not found: $id")
            return
        }

        val candidatesCheck = buildCandidateServers(context)
        if (candidatesCheck.isEmpty()) {
            call.reject("Please configure Render Backend URL in Settings before retrying.")
            return
        }

        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val backendUrl = prefs.getString("backend_url", "") ?: ""
        val apiKey = prefs.getString("api_key", "") ?: ""
        val defaultQuality = prefs.getString("default_quality", "best") ?: "best"

        val safeTargetUrl = targetUrl ?: ""
        val normUrl = normalizeUrl(safeTargetUrl)
        if (inFlightDownloads.putIfAbsent(normUrl, true) != null) {
            call.reject("Download already in progress for this link.")
            return
        }

        executeDownloadPipeline(normUrl, defaultQuality, targetTitle ?: "video", backendUrl, apiKey, null)
        val ret = JSObject().apply {
            this.put("started", true)
        }
        call.resolve(ret)
    }

    // ==================== FAVORITES & COLLECTIONS PLUGIN METHODS ====================
    @PluginMethod
    fun getFavoritesAndCollections(call: PluginCall) {
        val favs = getFavoritesArray(context)
        val cols = getCollectionsArray(context)
        val ret = JSObject().apply {
            val favJsArr = JSArray()
            for (i in 0 until favs.length()) {
                favJsArr.put(favs.getString(i))
            }
            this.put("favorites", favJsArr)

            val colsJsArr = JSArray()
            for (i in 0 until cols.length()) {
                val c = cols.getJSONObject(i)
                val cObj = JSObject().apply {
                    this.put("id", c.optString("id"))
                    this.put("name", c.optString("name"))
                    this.put("createdAt", c.optLong("createdAt"))
                    val vkArr = JSArray()
                    val vkJson = c.optJSONArray("videoKeys") ?: JSONArray()
                    for (j in 0 until vkJson.length()) {
                        vkArr.put(vkJson.getString(j))
                    }
                    this.put("videoKeys", vkArr)
                }
                colsJsArr.put(cObj)
            }
            this.put("collections", colsJsArr)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun toggleFavorite(call: PluginCall) {
        val mediaKey = call.getString("mediaKey")
        if (mediaKey.isNullOrBlank()) {
            call.reject("Missing required parameter: mediaKey")
            return
        }
        val isFav = toggleFavorite(context, mediaKey)
        val ret = JSObject().apply {
            this.put("mediaKey", mediaKey)
            this.put("isFavorite", isFav)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun createCollection(call: PluginCall) {
        val name = call.getString("name")?.trim()
        if (name.isNullOrBlank()) {
            call.reject("Missing required parameter: name")
            return
        }
        val cols = getCollectionsArray(context)
        val id = "col_" + System.currentTimeMillis()
        val newCol = JSONObject().apply {
            this.put("id", id)
            this.put("name", name)
            this.put("videoKeys", JSONArray())
            this.put("createdAt", System.currentTimeMillis())
        }
        cols.put(newCol)
        saveCollectionsArray(context, cols)

        val ret = JSObject().apply {
            val cObj = JSObject().apply {
                this.put("id", id)
                this.put("name", name)
                this.put("videoKeys", JSArray())
                this.put("createdAt", newCol.getLong("createdAt"))
            }
            this.put("collection", cObj)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun renameCollection(call: PluginCall) {
        val id = call.getString("id")
        val name = call.getString("name")?.trim()
        if (id.isNullOrBlank() || name.isNullOrBlank()) {
            call.reject("Missing required parameters: id or name")
            return
        }
        val cols = getCollectionsArray(context)
        var renamed = false
        for (i in 0 until cols.length()) {
            val c = cols.getJSONObject(i)
            if (c.optString("id") == id) {
                c.put("name", name)
                renamed = true
                break
            }
        }
        if (renamed) {
            saveCollectionsArray(context, cols)
        }
        val ret = JSObject().apply {
            this.put("renamed", renamed)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun deleteCollection(call: PluginCall) {
        val id = call.getString("id")
        if (id.isNullOrBlank()) {
            call.reject("Missing required parameter: id")
            return
        }
        val cols = getCollectionsArray(context)
        val newCols = JSONArray()
        var deleted = false
        for (i in 0 until cols.length()) {
            val c = cols.getJSONObject(i)
            if (c.optString("id") == id) {
                deleted = true
            } else {
                newCols.put(c)
            }
        }
        if (deleted) {
            saveCollectionsArray(context, newCols)
        }
        val ret = JSObject().apply {
            this.put("deleted", deleted)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun addToCollection(call: PluginCall) {
        val collectionId = call.getString("collectionId")
        val mediaKeys = call.getArray("mediaKeys")
        if (collectionId.isNullOrBlank() || mediaKeys == null) {
            call.reject("Missing required parameters: collectionId or mediaKeys")
            return
        }
        val cols = getCollectionsArray(context)
        var changed = false
        for (i in 0 until cols.length()) {
            val c = cols.getJSONObject(i)
            if (c.optString("id") == collectionId) {
                val vKeys = c.optJSONArray("videoKeys") ?: JSONArray()
                val currentSet = HashSet<String>()
                for (j in 0 until vKeys.length()) {
                    currentSet.add(vKeys.getString(j))
                }
                for (j in 0 until mediaKeys.length()) {
                    val k = mediaKeys.getString(j)
                    if (k.isNotBlank() && currentSet.add(k)) {
                        vKeys.put(k)
                        changed = true
                    }
                }
                c.put("videoKeys", vKeys)
                break
            }
        }
        if (changed) {
            saveCollectionsArray(context, cols)
        }
        val ret = JSObject().apply {
            this.put("success", true)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun removeFromCollection(call: PluginCall) {
        val collectionId = call.getString("collectionId")
        val mediaKeys = call.getArray("mediaKeys")
        if (collectionId.isNullOrBlank() || mediaKeys == null) {
            call.reject("Missing required parameters: collectionId or mediaKeys")
            return
        }
        val keysToRemove = HashSet<String>()
        for (i in 0 until mediaKeys.length()) {
            keysToRemove.add(mediaKeys.getString(i))
        }

        val cols = getCollectionsArray(context)
        var changed = false
        for (i in 0 until cols.length()) {
            val c = cols.getJSONObject(i)
            if (c.optString("id") == collectionId) {
                val vKeys = c.optJSONArray("videoKeys") ?: JSONArray()
                val newKeys = JSONArray()
                for (j in 0 until vKeys.length()) {
                    val k = vKeys.getString(j)
                    if (keysToRemove.contains(k)) {
                        changed = true
                    } else {
                        newKeys.put(k)
                    }
                }
                c.put("videoKeys", newKeys)
                break
            }
        }
        if (changed) {
            saveCollectionsArray(context, cols)
        }
        val ret = JSObject().apply {
            this.put("success", true)
        }
        call.resolve(ret)
    }

    // ==================== STATS PLUGIN METHODS ====================
    @PluginMethod
    fun getDownloadStats(call: PluginCall) {
        val stats = getStatsJson(context)
        val ret = JSObject().apply {
            this.put("totalDownloads", stats.optLong("totalDownloads", 0L))
            this.put("totalBytes", stats.optLong("totalBytes", 0L))
            this.put("videoCount", stats.optLong("videoCount", 0L))
            this.put("photoCount", stats.optLong("photoCount", 0L))
            this.put("failedCount", stats.optLong("failedCount", 0L))
            this.put("successRate", stats.optDouble("successRate", 100.0))
            this.put("busiestDay", stats.optString("busiestDay", "None"))
            this.put("averageBytes", stats.optLong("averageBytes", 0L))

            val platsObj = stats.optJSONObject("platformCounts") ?: JSONObject()
            val platRet = JSObject()
            val pKeys = platsObj.keys()
            while (pKeys.hasNext()) {
                val pk = pKeys.next()
                platRet.put(pk, platsObj.optLong(pk, 0L))
            }
            this.put("platformCounts", platRet)

            val dailyArr = stats.optJSONArray("dailyStats") ?: JSONArray()
            val dailyRet = JSArray()
            for (i in 0 until dailyArr.length()) {
                val d = dailyArr.getJSONObject(i)
                val dObj = JSObject().apply {
                    this.put("date", d.optString("date"))
                    this.put("downloads", d.optLong("downloads", 0L))
                    this.put("bytes", d.optLong("bytes", 0L))
                }
                dailyRet.put(dObj)
            }
            this.put("dailyStats", dailyRet)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun resetDownloadStats(call: PluginCall) {
        resetStats(context)
        val ret = JSObject().apply {
            this.put("reset", true)
        }
        call.resolve(ret)
    }

    // ==================== AUDIO EXTRACTOR PLUGIN METHODS ====================
    @PluginMethod
    fun extractAudio(call: PluginCall) {
        val uriStr = call.getString("uri")
        val title = call.getString("title") ?: "OmniDrop_Audio"
        if (uriStr.isNullOrBlank()) {
            call.reject("Missing required parameter: uri")
            return
        }
        val srcUri = Uri.parse(uriStr)
        extractAudioDirect(
            context,
            srcUri,
            title,
            onProgress = { pct ->
                val data = JSObject().apply {
                    this.put("percent", pct)
                    this.put("title", title)
                }
                notifyListeners("audioExtractProgress", data)
            },
            onSuccess = { outUri, fileName ->
                val ret = JSObject().apply {
                    this.put("success", true)
                    this.put("uri", outUri.toString())
                    this.put("fileName", fileName)
                    this.put("mimeType", "audio/mp4")
                    this.put("relativePath", "Music/OmniDrop")
                }
                call.resolve(ret)
            },
            onError = { err ->
                call.reject(err)
            }
        )
    }

    @PluginMethod
    fun openAudio(call: PluginCall) {
        val uriStr = call.getString("uri")
        if (uriStr.isNullOrBlank()) {
            call.reject("Missing required parameter: uri")
            return
        }
        try {
            val uri = Uri.parse(uriStr)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                this.setDataAndType(uri, "audio/*")
                this.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            val ret = JSObject().apply {
                this.put("success", true)
            }
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("No audio player found to open file: ${e.message ?: "Unknown error"}")
        }
    }

    @PluginMethod
    fun shareAudio(call: PluginCall) {
        val uriStr = call.getString("uri")
        val title = call.getString("title") ?: "OmniDrop Audio"
        if (uriStr.isNullOrBlank()) {
            call.reject("Missing required parameter: uri")
            return
        }
        try {
            val uri = Uri.parse(uriStr)
            val shareIntent = Intent(Intent.ACTION_SEND).apply {
                this.type = "audio/*"
                this.putExtra(Intent.EXTRA_STREAM, uri)
                this.putExtra(Intent.EXTRA_SUBJECT, title)
                this.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val chooser = Intent.createChooser(shareIntent, "Share audio").apply {
                this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(chooser)
            val ret = JSObject().apply {
                this.put("shared", true)
            }
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("Failed to share audio: ${e.message ?: "Unknown error"}")
        }
    }

    @PluginMethod
    fun showDownloadFailedNotification(call: PluginCall) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (!prefs.getBoolean("notify_download_fail", true)) {
            call.resolve()
            return
        }
        val title = call.getString("title") ?: "Download Failed"
        val message = call.getString("message") ?: "Download could not complete."
        NotificationHelper.showDownloadFailedNotification(context, title, message)
        call.resolve()
    }

    @PluginMethod
    fun getSystemChecks(call: PluginCall) {
        val ctx = context
        val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

        val overlayGranted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try { Settings.canDrawOverlays(ctx) } catch (_: Throwable) { true }
        } else {
            true
        }

        val postNotifGranted = if (Build.VERSION.SDK_INT >= 33) {
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
        val notificationsEnabled = try {
            NotificationManagerCompat.from(ctx).areNotificationsEnabled()
        } catch (_: Throwable) {
            true
        }
        val notificationsGranted = postNotifGranted && notificationsEnabled

        val mediaGranted = if (Build.VERSION.SDK_INT >= 33) {
            val v = ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_VIDEO) == PackageManager.PERMISSION_GRANTED
            val i = ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_IMAGES) == PackageManager.PERMISSION_GRANTED
            v && i
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }

        val installUpdatesGranted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try { ctx.packageManager.canRequestPackageInstalls() } catch (_: Throwable) { true }
        } else {
            true
        }

        val batteryUnrestricted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager
                pm?.isIgnoringBatteryOptimizations(ctx.packageName) ?: true
            } catch (_: Throwable) {
                true
            }
        } else {
            true
        }

        val floatingServiceRunning = FloatingBubbleService.isHealthyRunning() && prefs.getBoolean("floating_bubble_enabled", false)
        val lastFloatingError = prefs.getString(FloatingBubbleService.PREF_LAST_FLOATING_ERROR, "") ?: ""

        val ret = JSObject().apply {
            this.put("overlayGranted", overlayGranted)
            this.put("notificationsGranted", notificationsGranted)
            this.put("mediaGranted", mediaGranted)
            this.put("installUpdatesGranted", installUpdatesGranted)
            this.put("batteryUnrestricted", batteryUnrestricted)
            this.put("floatingServiceRunning", floatingServiceRunning)
            if (lastFloatingError.isNotBlank()) {
                this.put("floatingServiceLastError", lastFloatingError)
            }
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        val ctx = context
        val act = activity
        val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

        if (Build.VERSION.SDK_INT >= 33 && act != null) {
            val postGranted = ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
            if (!postGranted) {
                val alreadyAsked = prefs.getBoolean("asked_post_notifications", false)
                val shouldShow = ActivityCompat.shouldShowRequestPermissionRationale(act, Manifest.permission.POST_NOTIFICATIONS)
                if (!alreadyAsked || shouldShow) {
                    prefs.edit().putBoolean("asked_post_notifications", true).apply()
                    ActivityCompat.requestPermissions(act, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 993)
                    val ret = JSObject().apply { this.put("requested", true) }
                    call.resolve(ret)
                    return
                }
            }
        }

        try {
            val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                    this.putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)
                    this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
            } else {
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx.packageName)).apply {
                    this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
            }
            ctx.startActivity(intent)
        } catch (_: Throwable) {}

        val ret = JSObject().apply { this.put("requested", true) }
        call.resolve(ret)
    }

    @PluginMethod
    fun requestInstallPermission(call: PluginCall) {
        val ctx = context
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                val intent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + ctx.packageName)
                ).apply {
                    this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                ctx.startActivity(intent)
            } catch (_: Throwable) {
                try {
                    val fallback = Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + ctx.packageName)
                    ).apply {
                        this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    ctx.startActivity(fallback)
                } catch (_: Throwable) {}
            }
        }
        val ret = JSObject().apply { this.put("requested", true) }
        call.resolve(ret)
    }

    @PluginMethod
    fun requestBatteryUnrestricted(call: PluginCall) {
        val ctx = context
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                val intent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
                    this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                ctx.startActivity(intent)
            } catch (_: Throwable) {
                try {
                    val fallback = Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + ctx.packageName)
                    ).apply {
                        this.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    ctx.startActivity(fallback)
                } catch (_: Throwable) {}
            }
        }
        val ret = JSObject().apply { this.put("requested", true) }
        call.resolve(ret)
    }

    @PluginMethod
    fun getNetworkStatus(call: PluginCall) {
        val snap = detectNetworkSnapshot(context)
        val ret = JSObject().apply {
            this.put("isMobileData", snap.isMobileData)
            this.put("isMetered", snap.isMetered)
            this.put("transport", snap.transport)
            this.put("isConnected", snap.isConnected)
            this.put("isValidated", snap.isValidated)
            this.put("isRoaming", snap.isRoaming)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun getStorageUsage(call: PluginCall) {
        val ctx = context
        Thread {
            var videoBytes = 0L
            var videoCount = 0
            var photoBytes = 0L
            var photoCount = 0
            var audioBytes = 0L
            var audioCount = 0

            fun queryBucket(collection: Uri): Pair<Long, Int> {
                var sumBytes = 0L
                var count = 0
                try {
                    val pathCol = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        MediaStore.MediaColumns.RELATIVE_PATH
                    } else {
                        MediaStore.MediaColumns.DATA
                    }
                    val projection = arrayOf(MediaStore.MediaColumns.SIZE, pathCol)
                    val selection = "$pathCol LIKE ?"
                    val args = arrayOf("%OmniDrop%")
                    ctx.contentResolver.query(collection, projection, selection, args, null)?.use { cursor ->
                        val sizeIdx = cursor.getColumnIndex(MediaStore.MediaColumns.SIZE)
                        while (cursor.moveToNext()) {
                            count++
                            if (sizeIdx >= 0) {
                                val s = cursor.getLong(sizeIdx)
                                if (s > 0) sumBytes += s
                            }
                        }
                    }
                } catch (_: Throwable) {}
                return Pair(sumBytes, count)
            }

            try {
                val privFiles = getPrivateVideosDir(ctx).listFiles() ?: emptyArray()
                for (f in privFiles) {
                    if (f.isFile && !f.name.startsWith(".part_") && f.length() > 0L) {
                        videoCount++
                        videoBytes += f.length()
                    }
                }

                val imgUri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL)
                } else {
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                }
                val audUri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL)
                } else {
                    MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
                }

                val p = queryBucket(imgUri)
                photoBytes = p.first
                photoCount = p.second

                val a = queryBucket(audUri)
                audioBytes = a.first
                audioCount = a.second
            } catch (_: Throwable) {}

            val totalBytes = videoBytes + photoBytes + audioBytes
            val ret = JSObject().apply {
                this.put("videoBytes", videoBytes)
                this.put("videoCount", videoCount)
                this.put("photoBytes", photoBytes)
                this.put("photoCount", photoCount)
                this.put("audioBytes", audioBytes)
                this.put("audioCount", audioCount)
                this.put("totalBytes", totalBytes)
            }
            call.resolve(ret)
        }.start()
    }

    @PluginMethod
    fun getActiveServerStatus(call: PluginCall) {
        try {
            val role = getStickyActiveRole(context)
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val setAt = prefs.getLong(PREF_ACTIVE_SERVER_AT, 0L)
            val now = System.currentTimeMillis()
            val remainingMs = if (role == "backup" && setAt > 0L) {
                (STICKY_BACKUP_WINDOW_MS - (now - setAt)).coerceAtLeast(0L)
            } else {
                0L
            }
            val ret = JSObject().apply {
                this.put("activeServer", role)
                this.put("switchedAt", setAt)
                this.put("remainingSeconds", (remainingMs / 1000L).toInt())
                this.put("remainingMs", remainingMs)
            }
            call.resolve(ret)
        } catch (_: Throwable) {
            val ret = JSObject().apply {
                this.put("activeServer", "primary")
                this.put("switchedAt", 0L)
                this.put("remainingSeconds", 0)
                this.put("remainingMs", 0L)
            }
            call.resolve(ret)
        }
    }

    @PluginMethod
    fun setActiveServerStatus(call: PluginCall) {
        val role = call.getString("activeServer") ?: "primary"
        setStickyActiveRole(context, role)
        val ret = JSObject().apply {
            this.put("saved", true)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun runServerSpeedTest(call: PluginCall) {
        val rawUrl = call.getString("url") ?: call.getString("serverUrl") ?: ""
        val serverKey = call.getString("apiKey")?.trim() ?: ""
        val serverRole = call.getString("serverRole") ?: getStickyActiveRole(context)
        val normalizedBase = normalizeBaseServerUrl(rawUrl)
        if (normalizedBase.isBlank()) {
            call.reject("Missing server URL for speed test")
            return
        }

        val ctx = context
        Thread {
            try {
                if (!hasInternetConnection(ctx)) {
                    call.reject("No internet")
                    return@Thread
                }

                val headers = HashMap<String, String>().apply {
                    this["Accept-Encoding"] = "identity"
                    if (serverKey.isNotBlank()) {
                        this["x-api-key"] = serverKey
                    }
                }

                // 1. Run 5 small GET /health latency probes
                val healthSamples = ArrayList<Int>()
                var lastHealthErr = ""
                val healthUrl = "$normalizedBase/health"
                for (i in 1..5) {
                    val hResp = httpRequest(
                        context = ctx,
                        method = "GET",
                        url = healthUrl,
                        headers = headers,
                        connectTimeoutMs = 15000,
                        readTimeoutMs = 15000,
                        streamBody = false
                    )
                    if (hResp.isNoInternet) {
                        call.reject("No internet")
                        return@Thread
                    }
                    if (hResp.statusCode in 200..299) {
                        healthSamples.add(hResp.elapsedMs.toInt().coerceAtLeast(1))
                    } else {
                        lastHealthErr = hResp.friendlyError.ifBlank { "Server returned ${hResp.statusCode}" }
                        if (hResp.statusCode == 401 || hResp.statusCode == 403) {
                            call.reject(lastHealthErr)
                            return@Thread
                        }
                    }
                }

                if (healthSamples.isEmpty()) {
                    call.reject(lastHealthErr.ifBlank { "Server unreachable during ping probes" })
                    return@Thread
                }

                val avgLatencyMs = healthSamples.sum() / healthSamples.size
                val minLatencyMs = healthSamples.minOrNull() ?: avgLatencyMs
                val maxLatencyMs = healthSamples.maxOrNull() ?: avgLatencyMs

                // 2. Download 2 MB from GET /speedtest?size=2000000
                val speedUrl = "$normalizedBase/speedtest?size=2000000"
                var spConn: HttpURLConnection? = null
                var spInput: InputStream? = null
                try {
                    val dlStartNs = System.nanoTime()
                    val spResp = httpRequest(
                        context = ctx,
                        method = "GET",
                        url = speedUrl,
                        headers = headers,
                        connectTimeoutMs = 30000,
                        readTimeoutMs = 60000,
                        streamBody = true,
                        connectionRefCallback = { spConn = it }
                    )

                    if (spResp.statusCode == 404 || spResp.statusCode == 405) {
                        val unsupported = JSObject().apply {
                            this.put("supported", false)
                            this.put("serverRole", serverRole)
                            this.put("serverUrl", normalizedBase)
                            this.put("avgLatencyMs", avgLatencyMs)
                            this.put("minLatencyMs", minLatencyMs)
                            this.put("maxLatencyMs", maxLatencyMs)
                            this.put("mbps", 0.0)
                            this.put("bytesDownloaded", 0L)
                            this.put("downloadElapsedMs", 0L)
                            this.put("verdict", if (avgLatencyMs < 1500) "GOOD" else if (avgLatencyMs >= 4000) "VERY SLOW" else "SLOW")
                            this.put("testedAt", System.currentTimeMillis())
                            this.put("error", "Update your server to use the speed test")
                        }
                        call.resolve(unsupported)
                        return@Thread
                    }

                    if (spResp.isNoInternet) {
                        call.reject("No internet")
                        return@Thread
                    }

                    if (spResp.statusCode !in 200..299 || spResp.inputStream == null) {
                        call.reject(spResp.friendlyError.ifBlank { "Speed test failed (HTTP ${spResp.statusCode})" })
                        return@Thread
                    }

                    val spStream = spResp.inputStream ?: run {
                        call.reject(spResp.friendlyError.ifBlank { "Speed test failed (HTTP ${spResp.statusCode})" })
                        return@Thread
                    }
                    spInput = spStream
                    val buf = ByteArray(16384)
                    var totalBytesRead = 0L
                    var n: Int
                    while (spStream.read(buf).also { n = it } != -1) {
                        totalBytesRead += n
                    }
                    val elapsedNs = (System.nanoTime() - dlStartNs).coerceAtLeast(1_000_000L)
                    val elapsedMs = elapsedNs / 1_000_000L
                    val mbps = (totalBytesRead * 8.0) / (elapsedNs.toDouble() / 1_000_000_000.0) / 1_000_000.0
                    val roundedMbps = Math.round(mbps * 100.0) / 100.0

                    val verdict = when {
                        avgLatencyMs < 1500 && roundedMbps > 2.0 -> "GOOD"
                        avgLatencyMs >= 4000 || roundedMbps < 0.75 -> "VERY SLOW"
                        else -> "SLOW"
                    }

                    val res = JSObject().apply {
                        this.put("supported", true)
                        this.put("serverRole", serverRole)
                        this.put("serverUrl", normalizedBase)
                        this.put("avgLatencyMs", avgLatencyMs)
                        this.put("minLatencyMs", minLatencyMs)
                        this.put("maxLatencyMs", maxLatencyMs)
                        this.put("mbps", roundedMbps)
                        this.put("bytesDownloaded", totalBytesRead)
                        this.put("downloadElapsedMs", elapsedMs)
                        this.put("verdict", verdict)
                        this.put("testedAt", System.currentTimeMillis())
                    }
                    call.resolve(res)
                } finally {
                    try { spInput?.close() } catch (_: Throwable) {}
                }
            } catch (t: Throwable) {
                call.reject(t.message ?: "Speed test failed")
            }
        }.start()
    }

    private fun getOrCreateKeystoreSecretKey(alias: String): SecretKey {
        val keyStore = KeyStore.getInstance("AndroidKeyStore")
        keyStore.load(null)
        val existing = keyStore.getKey(alias, null) as? SecretKey
        if (existing != null) return existing

        val keyGenerator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES,
            "AndroidKeyStore"
        )
        val spec = KeyGenParameterSpec.Builder(
            alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        keyGenerator.init(spec)
        return keyGenerator.generateKey()
    }

    private fun getOrCreateDevKeystoreKey(): SecretKey {
        return getOrCreateKeystoreSecretKey(DEV_KEYSTORE_ALIAS)
    }

    @PluginMethod
    fun saveLocalDevAuthVault(call: PluginCall) {
        val vault = call.getString("vault")?.trim() ?: ""
        if (vault.isBlank()) {
            call.reject("Vault payload is required")
            return
        }
        try {
            val key = getOrCreateKeystoreSecretKey(DEV_LOCAL_VAULT_KEYSTORE_ALIAS)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            val iv = cipher.iv
            val encryptedBytes = cipher.doFinal(vault.toByteArray(Charsets.UTF_8))
            val payload = Base64.encodeToString(iv, Base64.NO_WRAP) + ":" +
                Base64.encodeToString(encryptedBytes, Base64.NO_WRAP)

            val prefs = context.getSharedPreferences(DEV_SECURE_PREFS_NAME, Context.MODE_PRIVATE)
            val committed = prefs.edit().putString(DEV_LOCAL_VAULT_PREF_KEY, payload).commit()
            call.resolve(JSObject().apply { this.put("saved", committed) })
        } catch (t: Throwable) {
            call.reject("Failed to store local owner vault in Android Keystore: ${t.message}")
        }
    }

    @PluginMethod
    fun getLocalDevAuthVault(call: PluginCall) {
        try {
            val prefs = context.getSharedPreferences(DEV_SECURE_PREFS_NAME, Context.MODE_PRIVATE)
            if (!prefs.contains(DEV_LOCAL_VAULT_PREF_KEY)) {
                call.resolve(JSObject().apply {
                    this.put("vault", JSONObject.NULL)
                    this.put("corrupted", false)
                })
                return
            }
            val payload = prefs.getString(DEV_LOCAL_VAULT_PREF_KEY, null)
            if (payload.isNullOrBlank() || !payload.contains(":")) {
                call.resolve(JSObject().apply {
                    this.put("vault", JSONObject.NULL)
                    this.put("corrupted", true)
                    this.put("error", "Encrypted local owner vault payload is malformed.")
                })
                return
            }
            val parts = payload.split(":", limit = 2)
            val iv = Base64.decode(parts[0], Base64.NO_WRAP)
            val cipherBytes = Base64.decode(parts[1], Base64.NO_WRAP)

            val key = getOrCreateKeystoreSecretKey(DEV_LOCAL_VAULT_KEYSTORE_ALIAS)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            val plain = String(cipher.doFinal(cipherBytes), Charsets.UTF_8)
            call.resolve(JSObject().apply {
                this.put("vault", plain)
                this.put("corrupted", false)
            })
        } catch (t: Throwable) {
            call.resolve(JSObject().apply {
                this.put("vault", JSONObject.NULL)
                this.put("corrupted", true)
                this.put("error", "Unable to decrypt local owner vault (${t.javaClass.simpleName}).")
            })
        }
    }

    @PluginMethod
    fun clearLocalDevAuthVault(call: PluginCall) {
        try {
            val committed = context.getSharedPreferences(DEV_SECURE_PREFS_NAME, Context.MODE_PRIVATE)
                .edit().remove(DEV_LOCAL_VAULT_PREF_KEY).commit()
            call.resolve(JSObject().apply { this.put("cleared", committed) })
        } catch (t: Throwable) {
            call.reject("Failed to clear local owner vault: ${t.message}")
        }
    }

    @PluginMethod
    fun saveDevSessionToken(call: PluginCall) {
        val token = call.getString("token")?.trim() ?: ""
        if (token.isBlank()) {
            call.reject("Token is required")
            return
        }
        try {
            val key = getOrCreateDevKeystoreKey()
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            val iv = cipher.iv
            val encryptedBytes = cipher.doFinal(token.toByteArray(Charsets.UTF_8))
            val payload = Base64.encodeToString(iv, Base64.NO_WRAP) + ":" +
                Base64.encodeToString(encryptedBytes, Base64.NO_WRAP)

            val prefs = context.getSharedPreferences(DEV_SECURE_PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().putString(DEV_SECURE_TOKEN_KEY, payload).commit()
            call.resolve(JSObject().apply { this.put("saved", true) })
        } catch (t: Throwable) {
            call.reject("Failed to store session in Android Keystore: ${t.message}")
        }
    }

    @PluginMethod
    fun getDevSessionToken(call: PluginCall) {
        try {
            val prefs = context.getSharedPreferences(DEV_SECURE_PREFS_NAME, Context.MODE_PRIVATE)
            val payload = prefs.getString(DEV_SECURE_TOKEN_KEY, null)
            if (payload.isNullOrBlank() || !payload.contains(":")) {
                call.resolve(JSObject().apply { this.put("token", JSONObject.NULL) })
                return
            }
            val parts = payload.split(":", limit = 2)
            val iv = Base64.decode(parts[0], Base64.NO_WRAP)
            val cipherBytes = Base64.decode(parts[1], Base64.NO_WRAP)

            val key = getOrCreateDevKeystoreKey()
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            val plain = String(cipher.doFinal(cipherBytes), Charsets.UTF_8)
            call.resolve(JSObject().apply { this.put("token", plain) })
        } catch (_: Throwable) {
            try {
                context.getSharedPreferences(DEV_SECURE_PREFS_NAME, Context.MODE_PRIVATE)
                    .edit().remove(DEV_SECURE_TOKEN_KEY).apply()
            } catch (_: Throwable) {}
            call.resolve(JSObject().apply { this.put("token", JSONObject.NULL) })
        }
    }

    @PluginMethod
    fun getNativeServerConfig(call: PluginCall) {
        try {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val rawPrimary = prefs.getString("backend_url", "") ?: ""
            val resolvedPrimary = normalizeBaseServerUrl(rawPrimary)
            val candidates = buildCandidateServers(context)
            val candidatesArr = JSArray()
            for (ep in candidates) {
                candidatesArr.put(JSObject().apply {
                    this.put("role", ep.role)
                    this.put("baseUrl", ep.baseUrl)
                })
            }
            val ret = JSObject().apply {
                this.put("gatewayUrl", "")
                this.put("backendUrl", resolvedPrimary)
                this.put("backupBackendUrl", "")
                this.put("autoSwitchToBackup", false)
                this.put("activeServer", "primary")
                this.put("candidates", candidatesArr)
            }
            call.resolve(ret)
        } catch (_: Throwable) {
            call.resolve(JSObject().apply {
                this.put("gatewayUrl", "")
                this.put("backendUrl", "")
                this.put("backupBackendUrl", "")
                this.put("autoSwitchToBackup", false)
                this.put("activeServer", "primary")
                this.put("candidates", JSArray())
            })
        }
    }

    @PluginMethod
    fun nativeDevRequest(call: PluginCall) {
        val rawEndpoint = call.getString("endpoint")?.trim() ?: ""
        val cleanEndpoint = if (rawEndpoint.startsWith("/")) rawEndpoint else "/$rawEndpoint"
        if (cleanEndpoint.isBlank() ||
            cleanEndpoint.contains("://") ||
            cleanEndpoint.contains("..") ||
            cleanEndpoint.contains('\n') ||
            cleanEndpoint.contains('\r')
        ) {
            call.reject("Invalid Developer endpoint")
            return
        }
        val isAllowedEndpoint =
            cleanEndpoint == "/health" ||
            cleanEndpoint == "/api/health" ||
            cleanEndpoint == "/api/dev" ||
            cleanEndpoint.startsWith("/api/dev/") ||
            cleanEndpoint == "/dev" ||
            cleanEndpoint.startsWith("/dev/") ||
            cleanEndpoint == "/gateway-admin" ||
            cleanEndpoint.startsWith("/gateway-admin/") ||
            cleanEndpoint == "/api/gateway-admin" ||
            cleanEndpoint.startsWith("/api/gateway-admin/")
        if (!isAllowedEndpoint) {
            call.reject("Unsupported Developer endpoint")
            return
        }

        val method = (call.getString("method") ?: "GET").trim().uppercase(Locale.US)
        if (method != "GET" && method != "POST" && method != "HEAD") {
            call.reject("Unsupported HTTP method")
            return
        }
        val bodyStr = if (call.data.has("body") && !call.data.isNull("body")) {
            call.getString("body")
        } else {
            null
        }
        val timeoutMs = (call.getInt("timeoutMs", 45000) ?: 45000).coerceIn(1000, 120000)
        val allowFailover = call.getBoolean("allowFailover", true) ?: true
        val preferredRole = call.getString("preferredRole")?.trim()?.lowercase(Locale.US)
        val preferredBaseUrl = call.getString("preferredBaseUrl")
            ?.let { normalizeBaseServerUrl(it) }
            ?.replace(Regex("/api/*$"), "")
            ?: ""
        val targetRoleOnly = call.getString("targetRole")?.trim()?.lowercase(Locale.US)

        val failoverStatusSet = HashSet<Int>()
        val failoverArr = call.getArray("failoverStatuses")
        if (failoverArr != null) {
            for (i in 0 until failoverArr.length()) {
                val st = failoverArr.optInt(i, -1)
                if (st > 0) failoverStatusSet.add(st)
            }
        } else if (allowFailover) {
            failoverStatusSet.addAll(listOf(404, 502, 503, 504))
        }

        val safeCallerHeaders = HashMap<String, String>()
        val callerHeadersObj = call.getObject("headers")
        if (callerHeadersObj != null) {
            val keys = callerHeadersObj.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                // Never let JavaScript override native x-api-key from buildCandidateServers(context)
                if (k.equals("x-api-key", ignoreCase = true)) continue
                val v = callerHeadersObj.optString(k, "")
                if (v.isNotBlank()) {
                    safeCallerHeaders[k] = v
                }
            }
        }

        val ctx = context.applicationContext ?: context
        Thread {
            try {
                val baseCandidates = buildCandidateServers(ctx)
                val orderedTargets = ArrayList<ServerEndpoint>()

                if (!targetRoleOnly.isNullOrBlank()) {
                    for (c in baseCandidates) {
                        if (c.role == targetRoleOnly) {
                            orderedTargets.add(c)
                        }
                    }
                } else {
                    if (preferredBaseUrl.isNotBlank() || !preferredRole.isNullOrBlank()) {
                        val matched = baseCandidates.firstOrNull { c ->
                            val cNoApi = c.baseUrl.replace(Regex("/api/*$"), "")
                            (preferredBaseUrl.isNotBlank() && cNoApi == preferredBaseUrl) ||
                                (!preferredRole.isNullOrBlank() && c.role == preferredRole)
                        }
                        if (matched != null) {
                            orderedTargets.add(matched)
                        }
                    }
                    for (c in baseCandidates) {
                        if (!orderedTargets.any { it.role == c.role && it.baseUrl == c.baseUrl }) {
                            orderedTargets.add(c)
                        }
                    }
                }

                if (orderedTargets.isEmpty()) {
                    val res = JSObject().apply {
                        this.put("ok", false)
                        this.put("missingConfig", true)
                        this.put("status", JSONObject.NULL)
                        this.put("contentType", JSONObject.NULL)
                        this.put("body", "")
                        this.put("elapsedMs", 0)
                        this.put("isTimeout", false)
                        this.put("isOffline", false)
                        this.put("serverRole", "primary")
                        this.put("baseUrl", "")
                    }
                    call.resolve(res)
                    return@Thread
                }

                val maxAttempts = 1
                var lastHttpResp: HttpResponseData? = null
                var lastHttpTarget: ServerEndpoint? = null
                var lastNetResp: HttpResponseData? = null
                var lastNetTarget: ServerEndpoint? = null

                for (idx in 0 until maxAttempts) {
                    val server = orderedTargets[idx]
                    val hasNext = idx < maxAttempts - 1
                    val baseClean = server.baseUrl.replace(Regex("/api/*$"), "")
                    val fullUrl = "$baseClean$cleanEndpoint"

                    val reqHeaders = HashMap<String, String>(safeCallerHeaders)
                    if (!reqHeaders.keys.any { it.equals("Accept", ignoreCase = true) }) {
                        reqHeaders["Accept"] = "application/json"
                    }
                    if (server.apiKey.isNotBlank()) {
                        reqHeaders["x-api-key"] = server.apiKey
                    }

                    val resp = httpRequest(
                        context = ctx,
                        method = method,
                        url = fullUrl,
                        headers = reqHeaders,
                        body = bodyStr,
                        connectTimeoutMs = timeoutMs,
                        readTimeoutMs = timeoutMs,
                        streamBody = false
                    )

                    if (resp.isNoInternet) {
                        val res = JSObject().apply {
                            this.put("ok", false)
                            this.put("missingConfig", false)
                            this.put("status", JSONObject.NULL)
                            this.put("contentType", JSONObject.NULL)
                            this.put("body", "")
                            this.put("elapsedMs", resp.elapsedMs)
                            this.put("isTimeout", false)
                            this.put("isOffline", true)
                            this.put("serverRole", server.role)
                            this.put("baseUrl", server.baseUrl)
                        }
                        call.resolve(res)
                        return@Thread
                    }

                    if (resp.statusCode <= 0) {
                        lastNetResp = resp
                        lastNetTarget = server
                        if (hasNext) continue
                        break
                    }

                    lastHttpResp = resp
                    lastHttpTarget = server

                    if (hasNext && failoverStatusSet.contains(resp.statusCode)) {
                        continue
                    }

                    if (allowFailover && resp.statusCode in 200..299 && server.role == "backup") {
                        val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                        if (prefs.getBoolean(PREF_AUTO_SWITCH_BACKUP, true)) {
                            setStickyActiveRole(ctx, "backup")
                        }
                    }

                    val ctRaw = resp.contentType?.split(";")?.firstOrNull()?.trim()?.lowercase(Locale.US)
                    val res = JSObject().apply {
                        this.put("ok", true)
                        this.put("missingConfig", false)
                        this.put("status", resp.statusCode)
                        this.put("contentType", ctRaw ?: JSONObject.NULL)
                        this.put("body", resp.bodyText())
                        this.put("elapsedMs", resp.elapsedMs)
                        this.put("isTimeout", false)
                        this.put("isOffline", false)
                        this.put("serverRole", server.role)
                        this.put("baseUrl", server.baseUrl)
                        this.put("connectDurationMs", resp.connectDurationMs)
                        this.put("ttfbMs", resp.ttfbMs)
                        this.put("errorCategory", resp.errorCategory)
                        this.put("isConnectTimeout", resp.isConnectTimeout)
                        this.put("isDnsFailure", resp.isDnsFailure)
                        this.put("isConnectionError", resp.isConnectionError)
                        this.put("transport", resp.activeTransport)
                        this.put("serverState", resp.serverState)
                    }
                    call.resolve(res)
                    return@Thread
                }

                if (lastHttpResp != null && lastHttpTarget != null) {
                    val ctRaw = lastHttpResp.contentType?.split(";")?.firstOrNull()?.trim()?.lowercase(Locale.US)
                    val res = JSObject().apply {
                        this.put("ok", true)
                        this.put("missingConfig", false)
                        this.put("status", lastHttpResp.statusCode)
                        this.put("contentType", ctRaw ?: JSONObject.NULL)
                        this.put("body", lastHttpResp.bodyText())
                        this.put("elapsedMs", lastHttpResp.elapsedMs)
                        this.put("isTimeout", false)
                        this.put("isOffline", false)
                        this.put("serverRole", lastHttpTarget.role)
                        this.put("baseUrl", lastHttpTarget.baseUrl)
                        this.put("connectDurationMs", lastHttpResp.connectDurationMs)
                        this.put("ttfbMs", lastHttpResp.ttfbMs)
                        this.put("errorCategory", lastHttpResp.errorCategory)
                        this.put("isConnectTimeout", false)
                        this.put("isDnsFailure", false)
                        this.put("isConnectionError", false)
                        this.put("transport", lastHttpResp.activeTransport)
                        this.put("serverState", lastHttpResp.serverState)
                    }
                    call.resolve(res)
                    return@Thread
                }

                val finalTarget = lastNetTarget ?: orderedTargets[0]
                val finalNet = lastNetResp
                val res = JSObject().apply {
                    this.put("ok", false)
                    this.put("missingConfig", false)
                    this.put("status", JSONObject.NULL)
                    this.put("contentType", JSONObject.NULL)
                    this.put("body", "")
                    this.put("elapsedMs", finalNet?.elapsedMs ?: 0L)
                    this.put("isTimeout", finalNet?.isTimeout ?: false)
                    this.put("isOffline", finalNet?.isNoInternet ?: false)
                    this.put("serverRole", finalTarget.role)
                    this.put("baseUrl", finalTarget.baseUrl)
                    this.put("connectDurationMs", finalNet?.connectDurationMs ?: 0L)
                    this.put("ttfbMs", finalNet?.ttfbMs ?: 0L)
                    this.put("errorCategory", finalNet?.errorCategory ?: "UNKNOWN")
                    this.put("isConnectTimeout", finalNet?.isConnectTimeout ?: false)
                    this.put("isDnsFailure", finalNet?.isDnsFailure ?: false)
                    this.put("isConnectionError", finalNet?.isConnectionError ?: false)
                    this.put("transport", finalNet?.activeTransport ?: "unknown")
                    this.put("serverState", finalNet?.serverState ?: "unknown")
                }
                call.resolve(res)
            } catch (t: Throwable) {
                call.reject("Native Developer request failed: ${t.javaClass.simpleName}")
            }
        }.start()
    }

    @PluginMethod
    fun nativeApiRequest(call: PluginCall) {
        val rawEndpoint = call.getString("endpoint")?.trim() ?: ""
        val cleanEndpoint = if (rawEndpoint.startsWith("/")) rawEndpoint else "/$rawEndpoint"
        val isAllowedEndpoint =
            cleanEndpoint == "/health" ||
            cleanEndpoint == "/api/health" ||
            cleanEndpoint == "/info" ||
            cleanEndpoint == "/api/info"
        if (!isAllowedEndpoint) {
            call.reject("Unsupported API endpoint")
            return
        }

        val method = (call.getString("method") ?: if (cleanEndpoint.endsWith("/info")) "POST" else "GET")
            .trim()
            .uppercase(Locale.US)
        if (method != "GET" && method != "POST") {
            call.reject("Unsupported HTTP method")
            return
        }

        val bodyStr = if (call.data.has("body") && !call.data.isNull("body")) {
            call.getString("body")
        } else {
            null
        }
        val connectTimeoutMs = (call.getInt("connectTimeoutMs", 20000) ?: 20000).coerceIn(2000, 60000)
        val readTimeoutMs = (call.getInt("readTimeoutMs", 35000) ?: 35000).coerceIn(2000, 120000)
        val overrideBaseRaw = call.getString("overrideBaseUrl")?.trim() ?: ""
        val overrideBaseNorm = if (overrideBaseRaw.isNotBlank()) normalizeBaseServerUrl(overrideBaseRaw) else ""

        val safeCallerHeaders = HashMap<String, String>()
        val callerHeadersObj = call.getObject("headers")
        if (callerHeadersObj != null) {
            val keys = callerHeadersObj.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                if (k.equals("x-api-key", ignoreCase = true)) continue
                val v = callerHeadersObj.optString(k, "")
                if (v.isNotBlank()) safeCallerHeaders[k] = v
            }
        }

        val ctx = context.applicationContext ?: context
        Thread {
            try {
                val orderedTargets: List<ServerEndpoint> = if (overrideBaseNorm.isNotBlank()) {
                    val uri = try { Uri.parse(overrideBaseNorm) } catch (_: Exception) { null }
                    val scheme = uri?.scheme?.lowercase(Locale.US) ?: ""
                    val host = uri?.host?.lowercase(Locale.US) ?: ""
                    val isLocal = host == "localhost" || host == "127.0.0.1"
                    if (host.isBlank() || (scheme != "https" && !(scheme == "http" && isLocal))) {
                        call.reject("Backend URL must use https://")
                        return@Thread
                    }
                    // Never send stored API keys to an arbitrary unsaved overrideBaseUrl
                    val savedPrimary = buildCandidateServers(ctx).firstOrNull()
                    val keyForOverride = if (savedPrimary != null && savedPrimary.baseUrl == overrideBaseNorm) {
                        savedPrimary.apiKey
                    } else {
                        ""
                    }
                    listOf(ServerEndpoint("primary", overrideBaseNorm, keyForOverride))
                } else {
                    buildCandidateServers(ctx)
                }

                if (orderedTargets.isEmpty()) {
                    call.resolve(JSObject().apply {
                        this.put("ok", false)
                        this.put("missingConfig", true)
                        this.put("status", JSONObject.NULL)
                        this.put("contentType", JSONObject.NULL)
                        this.put("body", "")
                        this.put("elapsedMs", 0)
                        this.put("isTimeout", false)
                        this.put("isOffline", false)
                        this.put("serverRole", "primary")
                        this.put("baseUrl", "")
                    })
                    return@Thread
                }

                // Single direct backend mode: never fail over to another server
                val maxTargets = 1
                var lastResp: HttpResponseData? = null
                var lastTarget: ServerEndpoint = orderedTargets[0]
                var failoverUsed = false

                for (idx in 0 until maxTargets) {
                    val server = orderedTargets[idx]
                    val hasNext = idx < maxTargets - 1
                    failoverUsed = idx > 0
                    val baseClean = server.baseUrl.replace(Regex("/api/*$"), "")
                    val fullUrl = "$baseClean$cleanEndpoint"
                    val reqHeaders = HashMap<String, String>(safeCallerHeaders)
                    if (!reqHeaders.keys.any { it.equals("Accept", ignoreCase = true) }) {
                        reqHeaders["Accept"] = "application/json"
                    }
                    if (server.apiKey.isNotBlank()) {
                        reqHeaders["x-api-key"] = server.apiKey
                    }

                    val resp = httpRequest(
                        context = ctx,
                        method = method,
                        url = fullUrl,
                        headers = reqHeaders,
                        body = bodyStr,
                        connectTimeoutMs = connectTimeoutMs,
                        readTimeoutMs = readTimeoutMs,
                        streamBody = false,
                        serverRole = server.role,
                        failoverUsed = failoverUsed
                    )
                    lastResp = resp
                    lastTarget = server

                    if (resp.isNoInternet) {
                        break
                    }
                    break
                }

                val r = lastResp
                val ctRaw = r?.contentType?.split(";")?.firstOrNull()?.trim()?.lowercase(Locale.US)
                call.resolve(JSObject().apply {
                    this.put("ok", (r?.statusCode ?: 0) > 0)
                    this.put("missingConfig", false)
                    this.put("status", if ((r?.statusCode ?: 0) > 0) r!!.statusCode else JSONObject.NULL)
                    this.put("contentType", ctRaw ?: JSONObject.NULL)
                    this.put("body", r?.bodyText() ?: "")
                    this.put("elapsedMs", r?.elapsedMs ?: 0L)
                    this.put("connectDurationMs", r?.connectDurationMs ?: 0L)
                    this.put("ttfbMs", r?.ttfbMs ?: 0L)
                    this.put("isTimeout", r?.isTimeout ?: false)
                    this.put("isConnectTimeout", r?.isConnectTimeout ?: false)
                    this.put("isDnsFailure", r?.isDnsFailure ?: false)
                    this.put("isConnectionError", r?.isConnectionError ?: false)
                    this.put("isOffline", r?.isNoInternet ?: false)
                    this.put("errorCategory", r?.errorCategory ?: "UNKNOWN")
                    this.put("serverState", r?.serverState ?: "unknown")
                    this.put("transport", r?.activeTransport ?: "unknown")
                    this.put("serverRole", lastTarget.role)
                    this.put("baseUrl", lastTarget.baseUrl)
                    this.put("failoverUsed", failoverUsed)
                    this.put("friendlyError", r?.friendlyError ?: "")
                })
            } catch (t: Throwable) {
                call.reject("Native API request failed: ${t.javaClass.simpleName}")
            }
        }.start()
    }

    @PluginMethod
    fun clearDevSessionToken(call: PluginCall) {
        try {
            context.getSharedPreferences(DEV_SECURE_PREFS_NAME, Context.MODE_PRIVATE)
                .edit().remove(DEV_SECURE_TOKEN_KEY).apply()
            call.resolve(JSObject().apply { this.put("cleared", true) })
        } catch (t: Throwable) {
            call.reject("Failed to clear session token: ${t.message}")
        }
    }
}


