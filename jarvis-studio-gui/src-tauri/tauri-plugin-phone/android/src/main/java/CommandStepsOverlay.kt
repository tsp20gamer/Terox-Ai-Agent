package com.jarvis.phone

import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.text.TextUtils
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.JSObject
import kotlin.math.roundToInt
import kotlin.math.abs

@InvokeArg
internal class CommandOverlayArgs {
    var id: String = ""
    var revision: Int = 0
    var rows: List<CommandOverlayRow> = emptyList()
    var finished: Boolean = false
}

internal class CommandOverlayRow {
    var id: String = ""
    var label: String = ""
    var state: String = "queued"
}

/** User controls for a single active TEROX command while another app is in front. */
internal class CommandStepsOverlay(private val activity: Activity) {
    private val context = activity.applicationContext
    private val windows = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private val handler = Handler(Looper.getMainLooper())
    private var panel: LinearLayout? = null
    private var layout: WindowManager.LayoutParams? = null
    private var rows: List<CommandOverlayRow> = emptyList()
    private var finished = false
    private var stopped = false
    private var compact = false
    private var positionedByUser = false
    private var dragActive = false
    private var dictationSession: String? = null
    private var draft: Pair<String, String>? = null
    private var retryStep: String? = null
    private var planId = ""
    private var revision = 0
    private var dismissed = false
    private val retiredPlans = ArrayDeque<String>()
    private val expire = Runnable { dismiss() }

    fun update(args: CommandOverlayArgs): JSObject = JSObject().apply {
        // Revision zero is a control poll. It never creates or changes a window.
        if (args.revision == 0) {
            if (args.id == planId) {
                put("active", panel != null || draft != null || retryStep != null || stopped)
                put("stopped", stopped)
                draft?.let { (step, text) ->
                    put("draftStep", step)
                    put("draft", text)
                }
                draft = null
                retryStep?.let { put("retryStep", it) }
                retryStep = null
            }
            return@apply
        }
        put("ok", false)
        if (activity.isDestroyed || args.id.isBlank() || args.rows.isEmpty() || args.id in retiredPlans)
            return@apply
        if (args.id != planId) {
            if (planId.isNotEmpty()) retiredPlans.addLast(planId)
            if (retiredPlans.size > 16) retiredPlans.removeFirst()
            close()
            planId = args.id
            revision = 0
            dismissed = false
            stopped = false
            draft = null
            retryStep = null
            compact = false
            positionedByUser = false
            dragActive = false
        }
        if (dismissed || args.revision <= revision) return@apply
        revision = args.revision
        if (!Settings.canDrawOverlays(context)) {
            close()
            put("needsPermission", true)
            return@apply
        }
        val keyguard = context.getSystemService(KeyguardManager::class.java)
        if (keyguard?.isKeyguardLocked == true) {
            dismiss()
            return@apply
        }
        try {
            rows = args.rows.take(6)
            finished = args.finished
            if (finished) cancelDictation()
            if (panel == null) attach()
            render()
            resetExpiry()
            put("ok", true)
        } catch (_: RuntimeException) {
            close()
        }
    }

    private fun attach() {
        val window = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        else
            @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE
        val params = WindowManager.LayoutParams(
            overlayWidth(), WindowManager.LayoutParams.WRAP_CONTENT, type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.LEFT
            x = (screenWidth() - width) / 2
            y = dp(12)
            title = "TEROX command steps"
        }
        windows.addView(window, params)
        panel = window
        layout = params
        window.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> updatePosition() }
    }

    private fun render() {
        val window = panel ?: return
        if (dragActive) return
        window.removeAllViews()
        window.visibility = if (dictationSession == null) View.VISIBLE else View.INVISIBLE
        window.setPadding(dp(if (compact) 8 else 12), dp(if (compact) 2 else 7), dp(if (compact) 8 else 12), dp(if (compact) 2 else 12))
        window.background = rounded("#0E1420", if (compact) 26 else 20, "#303D54")
        window.elevation = dp(10).toFloat()
        val header = LinearLayout(context).apply { gravity = Gravity.CENTER_VERTICAL }
        val handle = LinearLayout(context).apply { gravity = Gravity.CENTER_VERTICAL }
        handle.addView(tile("✓", "#182F49", "#A5D6FF"), LinearLayout.LayoutParams(dp(28), dp(28)))
        val done = rows.count { it.state == "completed" }
        val heading = caption(
            if (compact) "TEROX\n$done of ${rows.size} done" else "TEROX · $done of ${rows.size} done",
            if (compact) 12f else 15f, "#F1F6FF", bold = true,
        ).apply { setPadding(dp(9), 0, 0, 0) }
        handle.addView(heading)
        handle.contentDescription = if (compact) "Expand TEROX command steps. $done of ${rows.size} done"
            else "Collapse TEROX command steps"
        handle.setOnClickListener {
            compact = !compact
            render()
            resetExpiry()
        }
        makeDraggable(handle)
        header.addView(handle, LinearLayout.LayoutParams(0, dp(44), 1f))
        if (!compact) {
            header.addView(button("×", "#BBCDE5", null, 24f) { dismiss() }.apply {
                contentDescription = "Close TEROX command steps"
            }, LinearLayout.LayoutParams(dp(44), dp(44)))
        }
        window.addView(header)
        updatePosition()
        if (compact) return

        val list = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
        for (row in rows) {
            list.addView(renderRow(row), LinearLayout.LayoutParams(-1, -2).apply {
                topMargin = dp(5)
            })
        }
        val scroll = ScrollView(context)
        scroll.addView(list)
        val height = if (rows.size <= 2) -2 else dp(142)
        window.addView(scroll, LinearLayout.LayoutParams(-1, height))

        val pending = rows.firstOrNull { it.state in listOf("needs_message", "needs_input", "needs_retry", "waiting_for_approval") }
        if (!stopped && pending != null) {
            val actions = LinearLayout(context)
            if (pending.state == "needs_message") {
                actions.addView(button("Speak message", "#A5D6FF", "#182F49") {
                    launchDictation(pending)
                }, LinearLayout.LayoutParams(0, dp(44), 1f).apply { marginEnd = dp(6) })
            }
            if (pending.state == "needs_retry") {
                actions.addView(button(if (retryStep == null) "Retry lookup" else "Retrying…", "#A5D6FF", "#182F49") {
                    if (retryStep == null) {
                        retryStep = pending.id
                        render()
                    }
                }.apply { isEnabled = retryStep == null }, LinearLayout.LayoutParams(0, dp(44), 1f).apply { marginEnd = dp(6) })
            }
            actions.addView(button("Continue in TEROX", "#A5D6FF", "#182F49") {
                if (resumeTerox()) dismiss()
            }, LinearLayout.LayoutParams(0, dp(44), 1f))
            window.addView(actions, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(8) })
        }
        if (!finished) {
            val stop = button(if (stopped) "Stopping…" else "Stop remaining steps", "#FFBDB5", "#382523") {
                stopped = true
                cancelDictation()
                render()
            }.apply { isEnabled = !stopped }
            window.addView(stop, LinearLayout.LayoutParams(-1, dp(44)).apply { topMargin = dp(6) })
        }
    }

    private fun makeDraggable(view: View) {
        val slop = ViewConfiguration.get(context).scaledTouchSlop
        var startX = 0f
        var startY = 0f
        var windowX = 0
        var windowY = 0
        var moved = false
        view.setOnTouchListener { target, event ->
            val params = layout ?: return@setOnTouchListener false
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    startX = event.rawX
                    startY = event.rawY
                    windowX = params.x
                    windowY = params.y
                    moved = false
                    dragActive = true
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (event.rawX - startX).roundToInt()
                    val dy = (event.rawY - startY).roundToInt()
                    if (moved || abs(dx) > slop || abs(dy) > slop) {
                        moved = true
                        positionedByUser = true
                        target.isPressed = false
                        updatePosition(windowX + dx, windowY + dy)
                    }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    dragActive = false
                    if (event.actionMasked == MotionEvent.ACTION_UP && !moved) {
                        target.performClick()
                    } else render()
                    resetExpiry()
                    true
                }
                else -> true
            }
        }
    }

    private fun screenWidth() = dp(context.resources.configuration.screenWidthDp)

    private fun overlayWidth() = minOf(dp(if (compact) 144 else 362), screenWidth() - dp(16)).coerceAtLeast(1)

    private fun updatePosition(x: Int? = null, y: Int? = null) {
        val window = panel ?: return
        val params = layout ?: return
        val width = overlayWidth()
        val maxX = (screenWidth() - width - dp(4)).coerceAtLeast(0)
        val maxY = (dp(context.resources.configuration.screenHeightDp) - window.height - dp(8)).coerceAtLeast(0)
        val defaultX = if (compact) screenWidth() - width - dp(12) else (screenWidth() - width) / 2
        val left = (x ?: if (positionedByUser) params.x else defaultX).coerceIn(0, maxX)
        val top = (y ?: params.y).coerceIn(0, maxY)
        if (params.width == width && params.x == left && params.y == top) return
        params.width = width
        params.x = left
        params.y = top
        windows.updateViewLayout(window, params)
    }

    private fun resetExpiry() {
        handler.removeCallbacks(expire)
        val delay = when {
            !finished -> 90_000L
            rows.any { it.state == "failed" || it.state == "unconfirmed" } -> 14_000L
            else -> 7_000L
        }
        handler.postDelayed(expire, delay)
    }

    private fun launchDictation(step: CommandOverlayRow) {
        if (dictationSession != null) return
        dictationSession = CommandDictationActivity.open(activity, step.label) { text ->
            dictationSession = null
            if (text != null && !stopped && !finished &&
                rows.any { it.id == step.id && it.state == "needs_message" }
            ) {
                draft = step.id to text
                if (resumeTerox()) {
                    dismiss()
                    return@open
                }
            }
            render()
            resetExpiry()
        }
        render()
        resetExpiry()
    }

    private fun resumeTerox(): Boolean = try {
        activity.startActivity(Intent(activity, activity.javaClass).apply {
            addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        })
        true
    } catch (_: RuntimeException) {
        false
    }

    private fun cancelDictation() {
        val session = dictationSession ?: return
        dictationSession = null
        CommandDictationActivity.cancel(session)
    }

    private fun button(text: String, color: String, fill: String?, size: Float = 13f, click: () -> Unit) =
        caption(text, size, color, bold = true).apply {
            gravity = Gravity.CENTER
            if (fill != null) background = rounded(fill, 10)
            setOnClickListener { click() }
        }

    private fun renderRow(row: CommandOverlayRow): View {
        val label = row.label.take(100).replaceFirstChar { it.uppercase() }
        val (status, symbol) = when (row.state) {
            "running" -> (if (label.startsWith("Open ", true)) "Opening…" else "In progress") to "›"
            "completed" -> "Done" to "✓"
            "failed" -> "Failed" to "!"
            "stopped" -> "Stopped" to "–"
            "not_run" -> "Skipped" to "–"
            "needs_message" -> "Needs input" to "…"
            "needs_input" -> "Needs input" to "…"
            "needs_retry" -> "Retry available" to "!"
            "waiting_for_approval" -> "Confirm first" to "!"
            "queued" -> "To do" to "○"
            else -> "Unconfirmed" to "?"
        }
        val done = row.state == "completed"
        val active = row.state == "running"
        val statusColor = when {
            done -> "#91EDB8"
            active -> "#AAD8F3"
            row.state in listOf("needs_message", "needs_input", "needs_retry", "waiting_for_approval") -> "#EFCC91"
            row.state == "failed" -> "#FFBDB5"
            else -> "#BBCDE5"
        }
        return LinearLayout(context).apply {
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(44)
            setPadding(dp(8), dp(6), dp(9), dp(6))
            background = rounded(
                if (done) "#152B21" else "#151D2B",
                12,
                if (done) "#28553E" else "#28344B",
            )
            addView(tile(symbol, if (done) "#204833" else "#273550", statusColor),
                LinearLayout.LayoutParams(dp(27), dp(27)))
            addView(caption(label, 13f, "#F1F6FF", bold = true).apply {
                setPadding(dp(8), 0, dp(8), 0)
                maxLines = 2
                ellipsize = TextUtils.TruncateAt.END
            }, LinearLayout.LayoutParams(0, -2, 1f))
            addView(caption(status, 11f, statusColor))
        }
    }

    private fun caption(text: String, size: Float, color: String, bold: Boolean = false) =
        TextView(context).apply {
            this.text = text
            textSize = size
            setTextColor(Color.parseColor(color))
            if (bold) setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL))
        }

    private fun tile(text: String, fill: String, color: String) = caption(text, 16f, color).apply {
        gravity = Gravity.CENTER
        background = rounded(fill, 8)
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }

    private fun rounded(fill: String, radius: Int, stroke: String? = null) =
        GradientDrawable().apply {
            setColor(Color.parseColor(fill))
            cornerRadius = dp(radius).toFloat()
            if (stroke != null) setStroke(dp(1), Color.parseColor(stroke))
        }

    private fun dp(value: Int): Int = (value * context.resources.displayMetrics.density).roundToInt()

    private fun dismiss() {
        dismissed = true
        close()
    }

    fun close() {
        handler.removeCallbacks(expire)
        cancelDictation()
        dragActive = false
        val window = panel ?: return
        panel = null
        layout = null
        try {
            windows.removeViewImmediate(window)
        } catch (_: IllegalArgumentException) {
            // The system may have removed the window after a permission change.
        }
    }
}
