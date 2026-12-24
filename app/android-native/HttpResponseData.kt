package com.omnidrop.app.plugin

import java.io.InputStream
import java.net.HttpURLConnection

data class HttpResponseData(
    val statusCode: Int,
    val contentType: String?,
    val contentLength: Long = -1L,
    val headers: Map<String, String> = emptyMap(),
    val inputStream: InputStream? = null,
    val connection: HttpURLConnection? = null,
    val errorBody: String? = null,
    val elapsedMs: Long = 0L,
    val bodyBytes: ByteArray? = null,
    val errorDetail: String? = null,
    val isTimeout: Boolean = false,
    val isConnectTimeout: Boolean = false,
    val isNoInternet: Boolean = false,
    val isConnectionError: Boolean = false,
    val friendlyError: String = "",
    val locationHeader: String? = headers["location"],
    val connectDurationMs: Long = 0L,
    val ttfbMs: Long = 0L,
    val isDnsFailure: Boolean = false,
    val errorCategory: String = "",
    val activeTransport: String = "unknown",
    val serverState: String = "unknown",
    val retryCount: Int = 0,
    val failoverUsed: Boolean = false
) {
    fun bodyText(): String = bodyBytes?.toString(Charsets.UTF_8) ?: errorBody ?: ""
}
