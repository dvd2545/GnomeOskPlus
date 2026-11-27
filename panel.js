import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {Keyboard} from 'resource:///org/gnome/shell/ui/keyboard.js';
import * as InputSourceManager from 'resource:///org/gnome/shell/ui/status/keyboard.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MARGIN = 12;
const SPACING_CLASSES = ['osk-editor-spacing-0', 'osk-editor-spacing-1', 'osk-editor-spacing-2'];
const PANEL_SETTINGS = [
    'floating', 'floating-position', 'key-spacing',
    'font-scale', 'key-scale', 'haptic-feedback', 'haptic-strength',
];
const ARROW_CLUSTER_WIDTH = 2.5;
const MIN_PRESS_VISUAL_MS = 65;
const HAPTIC_DEBOUNCE_US = 22000;
const INVERTED_T_ARROWS = [
    {icon: 'go-previous-symbolic', keyval: Clutter.KEY_Left, label: 'เลื่อนซ้าย', col: 0, row: 0, width: 1, height: 2, half: false},
    {icon: 'go-up-symbolic', keyval: Clutter.KEY_Up, label: 'เลื่อนขึ้น', col: 1, row: 0, width: 1, height: 1, half: true},
    {icon: 'go-down-symbolic', keyval: Clutter.KEY_Down, label: 'เลื่อนลง', col: 1, row: 1, width: 1, height: 1, half: true},
    {icon: 'go-next-symbolic', keyval: Clutter.KEY_Right, label: 'เลื่อนขวา', col: 2, row: 0, width: 1, height: 2, half: false},
];

const clamp = (number, min, max) => Math.min(max, Math.max(min, number));
const roundHalf = number => Math.round(number * 2) / 2;

function findKeyboardKeyButton(actor) {
    let current = actor;
    for (let depth = 0; current && depth < 4; depth++) {
        if (current instanceof St.Button && current.has_style_class_name('keyboard-key'))
            return current;
        current = current.get_parent();
    }
    return null;
}

class HapticController {
    constructor(extensionPath) {
        this._scriptPath = GLib.build_filenamev([extensionPath, 'haptics.py']);
        this._enabled = false;
        this._strength = 55;
        this._proc = null;
        this._stdin = null;
        this._queue = [];
        this._writing = false;
        this._lastTapUs = 0;
        this._encoder = new TextEncoder();
    }

    configure(enabled, strength) {
        this._enabled = enabled;
        this._strength = clamp(strength, 10, 100);
        if (!enabled) {
            this.destroy();
            return;
        }
        if (this._proc)
            this._send(`strength ${this._strength}\n`);
    }

    tap() {
        if (!this._enabled)
            return;
        const now = GLib.get_monotonic_time();
        if (now - this._lastTapUs < HAPTIC_DEBOUNCE_US)
            return;
        this._lastTapUs = now;
        if (!this._ensureRunning())
            return;
        this._send('tap\n');
    }

    _ensureRunning() {
        if (this._proc && this._stdin)
            return true;
        try {
            this._proc = Gio.Subprocess.new(
                ['python3', '-u', this._scriptPath, String(this._strength)],
                Gio.SubprocessFlags.STDIN_PIPE
            );
            this._stdin = this._proc.get_stdin_pipe();
            this._queue = [];
            this._writing = false;
            const proc = this._proc;
            proc.wait_async(null, () => {
                if (this._proc === proc) {
                    this._proc = null;
                    this._stdin = null;
                    this._queue = [];
                    this._writing = false;
                }
            });
            return true;
        } catch {
            this._proc = null;
            this._stdin = null;
            this._queue = [];
            this._writing = false;
            return false;
        }
    }

    _send(text) {
        if (!this._stdin)
            return;
        // Avoid queueing redundant back-to-back tap commands.
        if (text === 'tap\n' && this._queue.at(-1) === 'tap\n')
            return;
        this._queue.push(text);
        this._flush();
    }

    _flush() {
        if (this._writing || !this._stdin || this._queue.length === 0)
            return;
        const next = this._queue.shift();
        this._writing = true;
        const stdin = this._stdin;
        try {
            stdin.write_bytes_async(
                new GLib.Bytes(this._encoder.encode(next)),
                GLib.PRIORITY_DEFAULT,
                null,
                (stream, res) => {
                    try {
                        stream.write_bytes_finish(res);
                    } catch {
                        if (this._stdin === stream)
                            this.destroy();
                        return;
                    }
                    if (this._stdin !== stream)
                        return;
                    this._writing = false;
                    this._flush();
                }
            );
        } catch {
            this.destroy();
        }
    }

    destroy() {
        const stdin = this._stdin;
        const proc = this._proc;
        this._stdin = null;
        this._proc = null;
        this._queue = [];
        this._writing = false;
        if (stdin) {
            try {
                stdin.close(null);
            } catch {
                // Ignore close errors.
            }
        }
        if (proc) {
            try {
                proc.force_exit();
            } catch {
                // Ignore if already exited.
            }
        }
    }
}

export class KeyboardPanel {
    constructor(settings, openPrefs, extensionPath) {
        this._settings = settings;
        this._openPrefs = openPrefs;
        this._haptics = new HapticController(extensionPath);
        this._animatedButtons = new Map();
        this._langLabels = new Set();
        this._activeArrowKeyval = null;
        this._ismHandlers = [];
        this._interfaceHandlers = [];
        this._suggestionHandlers = [];
        this._switchIdleId = 0;
        this._prefsIdleId = 0;
        this._toggleModeIdleId = 0;
        this._relayoutIdleId = 0;
        this._captureHandler = 0;
    }

    enable() {
        this._box = Main.layoutManager.keyboardBox;
        this._boxDefaults = [this._box.translation_x, this._box.translation_y, this._box.reactive];
        this._interfaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._enabled = true;
        const panel = this;
        this._hooks = [
            [Keyboard.prototype, '_addRowKeys', original => function (keys, layout, emojiVisible) {
                if (panel._enabled)
                    return panel._addRowKeys(this, original, keys, layout, emojiVisible);

                return original.call(this, keys, layout, emojiVisible);
            }],
            [Keyboard.prototype, '_relayout', original => function () {
                if (panel._enabled && panel._layout(this))
                    return;

                return original.call(this);
            }],
            [Keyboard.prototype, '_setActiveLevel', original => function (level) {
                const previous = this._currentPage;
                original.call(this, level);
                if (panel._enabled && previous !== this._currentPage) {
                    panel._layout(this);
                    panel._scheduleRelayout();
                }
            }],
            [Keyboard.prototype, 'setCursorLocation', original => function (window, ...coords) {
                return original.call(this, panel._enabled && panel._floating ? null : window, ...coords);
            }],
            [Main.layoutManager, '_updateKeyboardBox', original => function () {
                original.call(this);
                if (panel._enabled)
                    panel._refresh();
            }],
        ].map(([target, method, wrap]) => {
            const original = target[method];
            const wrapper = wrap(original);
            const own = Object.hasOwn(target, method);
            target[method] = wrapper;
            return {target, method, original, wrapper, own};
        });

        this._settingsHandlers = PANEL_SETTINGS.map(key =>
            this._settings.connect(`changed::${key}`, () => this._reload()));
        this._interfaceHandlers = ['color-scheme', 'gtk-theme'].map(key =>
            this._interfaceSettings.connect(`changed::${key}`, () => this._syncTheme()));
        this._boxVisibilityHandler = this._box.connect('notify::visible', () => {
            if (!this._box.visible) {
                this._releaseActiveArrow();
                this._stopDeleteRepeat();
                if (this._presented) {
                    this._presented = false;
                    this._place();
                }
            }
        });
        this._workAreaHandler = global.display.connect('workareas-changed', () => this._refresh());

        this._reload();
        Main.keyboard?.keyboardActor?._updateKeys();
    }

    disable() {
        this._enabled = false;
        this._clearIdles();
        this._releaseActiveArrow();
        this._stopDeleteRepeat();
        this._haptics.destroy();
        this._clearKeyAnimations();
        this._disconnectInputSourceManager();
        this._disconnectSuggestions();

        for (const {target, method, original, wrapper, own} of this._hooks) {
            if (target[method] !== wrapper)
                continue;
            if (own)
                target[method] = original;
            else
                delete target[method];
        }
        for (const id of this._settingsHandlers)
            this._settings.disconnect(id);
        for (const id of this._interfaceHandlers)
            this._interfaceSettings.disconnect(id);
        this._interfaceHandlers = [];
        this._interfaceSettings = null;
        this._box.disconnect(this._boxVisibilityHandler);
        global.display.disconnect(this._workAreaHandler);

        const keyboard = this._keyboard;
        if (keyboard) {
            if (this._captureHandler) {
                keyboard._aspectContainer?.disconnect(this._captureHandler);
                this._captureHandler = 0;
            }
            keyboard._aspectContainer?.set_style(null);
            if (keyboard._currentPage)
                keyboard._aspectContainer?.setRatio(...keyboard._currentPage.getRatio());
            keyboard._suggestions?.show();
            keyboard.disconnect(this._destroyHandler);
            keyboard.disconnect(this._keyboardVisibilityHandler);
            this._topbar?.destroy();
            keyboard.remove_style_class_name('osk-editor-panel');
            keyboard.remove_style_class_name('osk-editor-floating');
            keyboard.remove_style_class_name('osk-editor-dragging');
            keyboard.remove_style_class_name('osk-editor-dark');
            keyboard.remove_style_class_name('osk-editor-light');
            for (const style of SPACING_CLASSES)
                keyboard.remove_style_class_name(style);
            keyboard.set_scale(...this._actorDefaults.scale);
            keyboard.set_clip_to_allocation(this._actorDefaults.clip);
        }
        this._detach();
        if (keyboard) {
            keyboard._updateKeys();
            keyboard._relayout();
            if (keyboard._keyboardVisible && !keyboard.get_transition('translation-y'))
                keyboard.translation_y = -keyboard.height;
        }
    }

    _reload() {
        this._floating = this._settings.get_boolean('floating');
        this._spacing = this._settings.get_uint('key-spacing');
        this._fontScale = clamp(this._settings.get_uint('font-scale'), 80, 160);
        this._keyScale = clamp(this._settings.get_uint('key-scale'), 75, 130);
        const hapticEnabled = this._settings.get_boolean('haptic-feedback');
        const hapticStrength = this._settings.get_uint('haptic-strength');
        this._haptics.configure(hapticEnabled, hapticStrength);

        const [x, y] = this._settings.get_value('floating-position').deepUnpack();
        this._position = [Number.isFinite(x) ? clamp(x, 0, 1) : 0.5,
            Number.isFinite(y) ? clamp(y, 0, 1) : 1];
        if (this._floating)
            this._keyboard?.setCursorLocation(null);
        this._syncModeButton();
        this._applyFontScale();
        this._refresh();
    }

    _refresh() {
        Main.keyboard?.keyboardActor?._relayout();
    }

    _isDarkTheme() {
        if (!this._interfaceSettings)
            return true;
        const scheme = this._interfaceSettings.get_string('color-scheme');
        if (scheme === 'prefer-dark')
            return true;
        if (scheme === 'prefer-light')
            return false;
        return this._interfaceSettings.get_string('gtk-theme').toLowerCase().endsWith('-dark');
    }

    _syncTheme() {
        const keyboard = this._keyboard;
        if (!keyboard)
            return;

        if (this._isDarkTheme()) {
            keyboard.add_style_class_name('osk-editor-dark');
            keyboard.remove_style_class_name('osk-editor-light');
        } else {
            keyboard.add_style_class_name('osk-editor-light');
            keyboard.remove_style_class_name('osk-editor-dark');
        }
    }

    _syncModeButton() {
        if (!this._modeBtn || !this._modeIcon)
            return;

        if (this._floating) {
            this._modeIcon.icon_name = 'window-restore-symbolic';
            this._modeBtn.accessible_name = 'เปลี่ยนเป็นโหมดติดขอบล่าง (Dock)';
            this._modeBtn.add_style_class_name('osk-editor-top-btn-active');
        } else {
            this._modeIcon.icon_name = 'window-maximize-symbolic';
            this._modeBtn.accessible_name = 'เปลี่ยนเป็นโหมดคีย์บอร์ดลอย (Float)';
            this._modeBtn.remove_style_class_name('osk-editor-top-btn-active');
        }
    }

    _syncSuggestionsVisibility() {
        const suggestions = this._keyboard?._suggestions;
        if (!suggestions)
            return;
        const hasSuggestions = suggestions.get_children().some(child => child.visible);
        if (suggestions.visible !== hasSuggestions) {
            suggestions.visible = hasSuggestions;
            this._scheduleRelayout();
        }
    }

    _applyFontScale() {
        const content = this._keyboard?._aspectContainer;
        if (!content)
            return;
        const factor = (this._fontScale / 100).toFixed(2);
        content.set_style(`font-size: ${factor}em;`);
    }

    _stopDeleteRepeat() {
        const controller = this._keyboard?._keyboardController;
        if (controller?._deleteEnabled)
            controller.toggleDelete(false);
    }

    _attach(keyboard) {
        this._keyboard = keyboard;
        this._presented = keyboard._keyboardVisible;
        this._actorDefaults = {scale: keyboard.get_scale(), clip: keyboard.get_clip_to_allocation()};
        this._destroyHandler = keyboard.connect('destroy', () => this._detach());
        this._keyboardVisibilityHandler = keyboard.connect('visibility-changed', () => {
            if (keyboard._keyboardVisible && this._geometry) {
                this._presented = true;
                this._place();
            } else if (!keyboard._keyboardVisible) {
                this._releaseActiveArrow();
                this._stopDeleteRepeat();
            }
        });
        keyboard.add_style_class_name('osk-editor-panel');
        keyboard.set_clip_to_allocation(true);
        this._syncTheme();
        this._applyFontScale();

        this._topbar = this._buildTopBar();
        keyboard.insert_child_at_index(this._topbar, 0);
        this._syncModeButton();

        // Hide empty word-suggestions bar so it never leaves an invisible gap
        // between the top bar and the first row of keys.
        const suggestions = keyboard._suggestions;
        if (suggestions) {
            this._suggestionHandlers = [
                suggestions.connect('child-added', () => this._syncSuggestionsVisibility()),
                suggestions.connect('child-removed', () => this._syncSuggestionsVisibility()),
            ];
            suggestions.visible = suggestions.get_children().some(child => child.visible);
        }

        // Capture touch/pointer press & release on keyboard keys for immediate
        // tactile animation, haptic pulse, and releasing long-pressed delete cleanly.
        this._lastPressedKeyBtn = null;
        this._captureHandler = keyboard._aspectContainer.connect('captured-event', (_actor, event) => {
            const type = event.type();
            if (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN) {
                const btn = findKeyboardKeyButton(event.get_source());
                if (btn) {
                    this._attachKeyAnimation(btn);
                    this._pressKeyVisual(btn);
                    this._lastPressedKeyBtn = btn;
                    this._haptics.tap();
                }
            } else if (type === Clutter.EventType.BUTTON_RELEASE ||
                       type === Clutter.EventType.TOUCH_END ||
                       type === Clutter.EventType.TOUCH_CANCEL) {
                if (this._lastPressedKeyBtn) {
                    this._releaseKeyVisual(this._lastPressedKeyBtn);
                    this._lastPressedKeyBtn = null;
                }
                // GNOME Shell's delete long-press cancels ClickGesture so 'released'
                // never fires on finger-up. Always stop delete repeat on release.
                this._stopDeleteRepeat();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        const ism = InputSourceManager.getInputSourceManager();
        this._ismHandlers = [
            ism.connect('current-source-changed', () => this._updateLanguageLabels(true)),
            ism.connect('sources-changed', () => this._updateLanguageLabels(false)),
        ];
        this._updateLanguageLabels(false);
    }

    _buildTopBar() {
        const topbar = new St.Widget({
            style_class: 'osk-editor-topbar',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: false,
        });

        this._pill = new St.Widget({
            style_class: 'osk-editor-pill',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._pill.set_pivot_point(0.5, 0.5);

        this._dragArea = new St.Bin({
            style_class: 'osk-editor-drag-area',
            accessible_name: 'ลากเพื่อย้ายหรือปรับขนาดคีย์บอร์ด',
            reactive: true,
            track_hover: true,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: this._pill,
        });
        this._dragArea.connect('notify::hover', () => {
            if (!this._dragOrigin)
                this._easePill(this._dragArea.hover ? 1.35 : 1.0, 1.0, 140, Clutter.AnimationMode.EASE_OUT_QUAD);
        });

        const drag = new Clutter.PanGesture({min_n_points: 1, max_n_points: 1});
        this._dragArea.add_action(drag);
        drag.connect('recognize', () => {
            if (!this._geometry)
                return;
            if (this._floating) {
                const {x, y} = this._geometry;
                this._dragOrigin = {mode: 'move', x, y};
            } else {
                this._dragOrigin = {
                    mode: 'resize',
                    startHeight: this._geometry.height,
                    baseHeight: this._geometry.baseDockedHeight,
                };
            }
            this._keyboard?.add_style_class_name('osk-editor-dragging');
            this._pill.add_style_class_name('osk-editor-pill-active');
            this._easePill(1.55, 1.15, 110, Clutter.AnimationMode.EASE_OUT_QUAD);
        });
        drag.connect('pan-update', () => {
            if (!this._dragOrigin)
                return;
            const delta = drag.get_accumulated_delta_abs();
            if (this._dragOrigin.mode === 'move')
                this._move(delta.get_x(), delta.get_y());
            else
                this._resizeDocked(delta.get_y());
        });
        drag.connect('end', () => {
            if (!this._dragOrigin)
                return;
            const {mode} = this._dragOrigin;
            this._dragOrigin = null;
            this._endDragVisuals();
            if (mode === 'move')
                this._settings.set_value('floating-position', new GLib.Variant('(dd)', this._position));
            else
                this._settings.set_uint('key-scale', this._keyScale);
        });
        drag.connect('cancel', () => {
            if (this._dragOrigin) {
                this._dragOrigin = null;
                this._endDragVisuals();
                this._reload();
            }
        });
        topbar.add_child(this._dragArea);

        const controls = new St.BoxLayout({
            style_class: 'osk-editor-controls',
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: false,
        });

        // Top-left cluster: Settings + Dock/Float window toggle
        const leftGroup = new St.BoxLayout({
            style_class: 'osk-editor-top-left',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const settingsBtn = new St.Button({
            style_class: 'osk-editor-top-btn',
            accessible_name: 'ตั้งค่าส่วนขยายคีย์บอร์ด',
            can_focus: false,
            reactive: true,
            track_hover: true,
            child: new St.Icon({
                icon_name: 'emblem-system-symbolic',
                style_class: 'osk-editor-top-icon',
            }),
        });
        this._attachKeyAnimation(settingsBtn, true);
        settingsBtn.connect('clicked', () => this._scheduleOpenPreferences());
        leftGroup.add_child(settingsBtn);

        this._modeIcon = new St.Icon({
            icon_name: 'window-maximize-symbolic',
            style_class: 'osk-editor-top-icon',
        });
        this._modeBtn = new St.Button({
            style_class: 'osk-editor-top-btn',
            accessible_name: 'สลับโหมดติดขอบล่าง/ลอย',
            can_focus: false,
            reactive: true,
            track_hover: true,
            child: this._modeIcon,
        });
        this._attachKeyAnimation(this._modeBtn, true);
        this._modeBtn.connect('clicked', () => this._scheduleToggleFloating());
        leftGroup.add_child(this._modeBtn);

        controls.add_child(leftGroup);

        controls.add_child(new St.Widget({x_expand: true, reactive: false}));

        // Top-right: hide keyboard button
        const hideBtn = new St.Button({
            style_class: 'osk-editor-top-btn',
            accessible_name: 'ซ่อนคีย์บอร์ด',
            can_focus: false,
            reactive: true,
            track_hover: true,
            child: new St.Icon({
                icon_name: 'osk-hide-symbolic',
                style_class: 'osk-editor-top-icon',
            }),
        });
        this._attachKeyAnimation(hideBtn, true);
        hideBtn.connect('clicked', () => this._keyboard?.close(true));
        controls.add_child(hideBtn);

        topbar.add_child(controls);
        return topbar;
    }

    _attachDeleteReleaseGuard(layout) {
        for (const child of layout.get_children()) {
            const btn = child.keyButton;
            if (!btn || child._oskDeleteGuarded)
                continue;
            const icon = btn.get_child();
            if (!(icon instanceof St.Icon) || icon.icon_name !== 'osk-delete-symbolic')
                continue;
            child._oskDeleteGuarded = true;
            btn.connect('notify::pressed', () => {
                if (!btn.pressed)
                    this._stopDeleteRepeat();
            });
            btn.connect('notify::mapped', () => {
                if (!btn.mapped)
                    this._stopDeleteRepeat();
            });
            btn.connect('destroy', () => this._stopDeleteRepeat());
        }
    }

    _addRowKeys(keyboard, original, keys, layout, emojiVisible) {
        const hasDelete = keys.some(k => k.action === 'delete');
        const hasLanguage = keys.some(k => k.action === 'languageMenu');
        const hasSpace = keys.some(k => k.strings?.[0] === ' ');
        const hasHide = keys.some(k => k.action === 'hide');

        if (!hasLanguage && !hasHide) {
            const result = original.call(keyboard, keys, layout, emojiVisible);
            if (hasDelete)
                this._attachDeleteReleaseGuard(layout);
            return result;
        }

        // Special-purpose layouts (digits/phone/number) without a language/space row:
        // drop the duplicate hide key (already in top-right) and redistribute its width.
        if (!hasLanguage || !hasSpace) {
            const kept = [];
            let freed = 0;
            for (const key of keys) {
                if (key.action === 'hide') {
                    freed += key.width ?? 1;
                    continue;
                }
                kept.push({...key, strings: key.strings ? [...key.strings] : undefined});
            }
            if (freed > 0 && kept.length > 0)
                kept[kept.length - 1].width = (kept[kept.length - 1].width ?? 1) + freed;
            const result = original.call(keyboard, kept, layout, emojiVisible);
            if (hasDelete)
                this._attachDeleteReleaseGuard(layout);
            return result;
        }

        // Standard bottom row (Spacebar row):
        // Left: Language switch key | Middle: ?123, symbols/emoji, Spacebar | Right: Inverted-T arrows
        const totalWidth = keys.reduce((sum, k) => sum + (k.width ?? 1) + (k.leftOffset ?? 0), 0);
        const kept = [];
        let spaceKey = null;
        for (const key of keys) {
            if (key.action === 'languageMenu' || key.action === 'hide')
                continue;
            if (key.action === 'emoji' && !emojiVisible)
                continue;
            const copy = {...key, strings: key.strings ? [...key.strings] : undefined};
            if (copy.action === 'emoji' && (copy.width ?? 1) > 1)
                copy.width = 1;
            if (copy.strings?.[0] === ' ')
                spaceKey = copy;
            kept.push(copy);
        }

        let langWidth = 1.5;
        const arrowWidth = ARROW_CLUSTER_WIDTH;
        const otherWidthOf = list => list.reduce((sum, k) =>
            k === spaceKey ? sum : sum + (k.width ?? 1) + (k.leftOffset ?? 0), 0);

        let otherWidth = otherWidthOf(kept);
        let spaceWidth = totalWidth - langWidth - arrowWidth - otherWidth;

        if (spaceWidth < 2.0) {
            langWidth = 1.0;
            spaceWidth = totalWidth - langWidth - arrowWidth - otherWidth;
        }
        if (spaceWidth < 2.0) {
            const emojiIdx = kept.findIndex(k => k.action === 'emoji');
            if (emojiIdx !== -1) {
                kept.splice(emojiIdx, 1);
                otherWidth = otherWidthOf(kept);
                spaceWidth = totalWidth - langWidth - arrowWidth - otherWidth;
            }
        }

        if (spaceKey)
            spaceKey.width = Math.max(1.5, roundHalf(spaceWidth));

        layout.appendKey(this._buildLanguageKey(), langWidth);
        original.call(keyboard, kept, layout, emojiVisible);
        layout.appendKey(this._buildArrowCluster(), arrowWidth);
    }

    _currentLanguageCode() {
        const ism = InputSourceManager.getInputSourceManager();
        return (ism.currentSource?.shortName || 'EN').toUpperCase();
    }

    _buildLanguageKey() {
        const container = new St.BoxLayout({style_class: 'key-container'});

        const label = new St.Label({
            text: this._currentLanguageCode(),
            style_class: 'osk-editor-lang-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.set_pivot_point(0.5, 0.5);
        this._langLabels.add(label);
        label.connect('destroy', () => this._langLabels.delete(label));

        const content = new St.BoxLayout({
            style_class: 'osk-editor-lang-box',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        content.add_child(new St.Icon({
            icon_name: 'osk-layout-symbolic',
            style_class: 'osk-editor-lang-icon',
        }));
        content.add_child(label);

        const button = new St.Button({
            style_class: 'keyboard-key default-key osk-editor-lang-key',
            accessible_name: 'เปลี่ยนภาษา',
            can_focus: false,
            x_expand: true,
            y_expand: true,
            child: content,
        });
        button.connect('clicked', () => this._scheduleCycleLanguage());
        container.add_child(button);
        return container;
    }

    _buildArrowCluster() {
        const container = new St.BoxLayout({
            style_class: 'key-container',
            x_expand: true,
            y_expand: true,
        });

        const gridLayout = new Clutter.GridLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            column_homogeneous: true,
            row_homogeneous: true,
            column_spacing: 2,
            row_spacing: 2,
        });
        const grid = new St.Widget({
            layout_manager: gridLayout,
            style_class: 'osk-editor-arrow-grid',
            x_expand: true,
            y_expand: true,
        });

        for (const {icon, keyval, label, col, row, width, height, half} of INVERTED_T_ARROWS) {
            const btn = new St.Button({
                style_class: half
                    ? 'keyboard-key default-key osk-editor-arrow-key osk-editor-arrow-half'
                    : 'keyboard-key default-key osk-editor-arrow-key',
                accessible_name: label,
                can_focus: false,
                x_expand: true,
                y_expand: true,
                child: new St.Icon({
                    icon_name: icon,
                    style_class: half ? 'osk-editor-arrow-icon-half' : 'osk-editor-arrow-icon',
                }),
            });
            btn.connect('notify::pressed', () => {
                if (btn.pressed)
                    this._pressArrow(keyval);
                else
                    this._releaseArrow(keyval);
            });
            btn.connect('notify::mapped', () => {
                if (!btn.mapped)
                    this._releaseArrow(keyval);
            });
            btn.connect('destroy', () => this._releaseArrow(keyval));
            gridLayout.attach(btn, col, row, width, height);
        }

        container.add_child(grid);
        return container;
    }

    _easePill(scaleX, scaleY, duration, mode) {
        if (!this._pill)
            return;
        this._pill.remove_transition('scale-x');
        this._pill.remove_transition('scale-y');
        this._pill.ease({
            scale_x: scaleX,
            scale_y: scaleY,
            duration,
            mode,
        });
    }

    _endDragVisuals() {
        this._keyboard?.remove_style_class_name('osk-editor-dragging');
        this._pill?.remove_style_class_name('osk-editor-pill-active');
        const targetScaleX = this._dragArea?.hover ? 1.35 : 1.0;
        this._easePill(targetScaleX, 1.0, 180, Clutter.AnimationMode.EASE_OUT_BACK);
    }

    _updateLanguageLabels(animate) {
        const shortName = this._currentLanguageCode();
        for (const label of this._langLabels) {
            if (label.text === shortName)
                continue;
            label.text = shortName;
            if (animate) {
                label.remove_transition('scale-x');
                label.remove_transition('scale-y');
                label.set_scale(0.75, 0.75);
                label.ease({
                    scale_x: 1.0,
                    scale_y: 1.0,
                    duration: 180,
                    mode: Clutter.AnimationMode.EASE_OUT_BACK,
                });
            }
        }
    }

    _clearIdles() {
        for (const field of ['_switchIdleId', '_prefsIdleId', '_toggleModeIdleId', '_relayoutIdleId']) {
            if (this[field]) {
                GLib.source_remove(this[field]);
                this[field] = 0;
            }
        }
    }

    _scheduleRelayout() {
        if (this._relayoutIdleId)
            return;
        this._relayoutIdleId = GLib.idle_add_once(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._relayoutIdleId = 0;
            if (this._enabled)
                this._refresh();
        });
    }

    _scheduleCycleLanguage() {
        if (this._switchIdleId)
            return;

        this._switchIdleId = GLib.idle_add_once(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._switchIdleId = 0;
            if (!this._enabled)
                return;
            this._cycleLanguage();
        });
    }

    _cycleLanguage() {
        const ism = InputSourceManager.getInputSourceManager();
        const indexes = Object.keys(ism.inputSources).map(Number).sort((a, b) => a - b);
        if (indexes.length < 2)
            return;

        const current = ism.currentSource;
        const pos = current ? indexes.indexOf(current.index) : -1;
        const nextIndex = indexes[(pos + 1) % indexes.length];
        const nextSource = ism.inputSources[nextIndex];
        if (nextSource)
            ism.activateInputSource(nextSource, true);
    }

    _scheduleOpenPreferences() {
        if (this._prefsIdleId)
            return;
        this._prefsIdleId = GLib.idle_add_once(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._prefsIdleId = 0;
            if (!this._enabled)
                return;
            try {
                Promise.resolve(this._openPrefs?.()).catch(() => {});
            } catch {
                // Ignore if preferences dialog is already open.
            }
        });
    }

    _scheduleToggleFloating() {
        if (this._toggleModeIdleId)
            return;
        this._toggleModeIdleId = GLib.idle_add_once(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._toggleModeIdleId = 0;
            if (!this._enabled)
                return;
            this._settings.set_boolean('floating', !this._floating);
        });
    }

    _pressArrow(keyval) {
        if (this._activeArrowKeyval === keyval)
            return;
        this._releaseActiveArrow();
        this._activeArrowKeyval = keyval;
        this._keyboard?._keyboardController?.keyvalPress(keyval);
    }

    _releaseArrow(keyval) {
        if (this._activeArrowKeyval !== keyval)
            return;
        this._activeArrowKeyval = null;
        this._keyboard?._keyboardController?.keyvalRelease(keyval);
    }

    _releaseActiveArrow() {
        if (this._activeArrowKeyval === null)
            return;
        const keyval = this._activeArrowKeyval;
        this._activeArrowKeyval = null;
        this._keyboard?._keyboardController?.keyvalRelease(keyval);
    }

    _attachKeyAnimation(button, withHaptics = false) {
        if (this._animatedButtons.has(button))
            return;

        button.set_pivot_point(0.5, 0.5);
        const state = {
            pressId: 0,
            destroyId: 0,
            releaseTimerId: 0,
            pressedAtMs: 0,
            pressedVisual: false,
        };
        state.pressId = button.connect('notify::pressed', () => {
            if (button.pressed) {
                this._pressKeyVisual(button);
                if (withHaptics)
                    this._haptics.tap();
            } else {
                this._releaseKeyVisual(button);
            }
        });
        state.destroyId = button.connect('destroy', () => {
            if (state.releaseTimerId) {
                GLib.source_remove(state.releaseTimerId);
                state.releaseTimerId = 0;
            }
            this._animatedButtons.delete(button);
        });
        this._animatedButtons.set(button, state);
    }

    _pressKeyVisual(button) {
        const state = this._animatedButtons.get(button);
        if (!state)
            return;
        if (state.releaseTimerId) {
            GLib.source_remove(state.releaseTimerId);
            state.releaseTimerId = 0;
        }
        state.pressedAtMs = GLib.get_monotonic_time() / 1000;
        if (state.pressedVisual)
            return;
        state.pressedVisual = true;
        button.add_style_class_name('osk-editor-key-pressed');
        button.remove_transition('scale-x');
        button.remove_transition('scale-y');
        button.remove_transition('translation-y');
        button.ease({
            scale_x: 0.87,
            scale_y: 0.87,
            translation_y: 2,
            duration: 55,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _releaseKeyVisual(button) {
        const state = this._animatedButtons.get(button);
        if (!state || !state.pressedVisual)
            return;

        const elapsed = (GLib.get_monotonic_time() / 1000) - state.pressedAtMs;
        const remaining = Math.max(0, Math.round(MIN_PRESS_VISUAL_MS - elapsed));
        const finishRelease = () => {
            state.releaseTimerId = 0;
            if (!this._animatedButtons.has(button) || button.pressed)
                return;
            state.pressedVisual = false;
            button.remove_style_class_name('osk-editor-key-pressed');
            button.remove_transition('scale-x');
            button.remove_transition('scale-y');
            button.remove_transition('translation-y');
            button.ease({
                scale_x: 1.0,
                scale_y: 1.0,
                translation_y: 0,
                duration: 200,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        };

        if (state.releaseTimerId) {
            GLib.source_remove(state.releaseTimerId);
            state.releaseTimerId = 0;
        }
        if (remaining > 8)
            state.releaseTimerId = GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, remaining, finishRelease);
        else
            finishRelease();
    }

    _clearKeyAnimations() {
        for (const [button, state] of this._animatedButtons) {
            if (state.releaseTimerId) {
                GLib.source_remove(state.releaseTimerId);
                state.releaseTimerId = 0;
            }
            button.disconnect(state.pressId);
            button.disconnect(state.destroyId);
            button.remove_style_class_name('osk-editor-key-pressed');
            button.remove_transition('scale-x');
            button.remove_transition('scale-y');
            button.remove_transition('translation-y');
            button.set_scale(1.0, 1.0);
            button.translation_y = 0;
        }
        this._animatedButtons.clear();
    }

    _disconnectInputSourceManager() {
        if (!this._ismHandlers.length)
            return;
        const ism = InputSourceManager.getInputSourceManager();
        for (const id of this._ismHandlers)
            ism.disconnect(id);
        this._ismHandlers = [];
    }

    _disconnectSuggestions() {
        if (!this._suggestionHandlers.length)
            return;
        const suggestions = this._keyboard?._suggestions;
        if (suggestions) {
            for (const id of this._suggestionHandlers)
                suggestions.disconnect(id);
        }
        this._suggestionHandlers = [];
    }

    _detach() {
        this._clearIdles();
        this._releaseActiveArrow();
        this._stopDeleteRepeat();
        this._disconnectInputSourceManager();
        this._disconnectSuggestions();
        this._animatedButtons.clear();
        this._langLabels.clear();
        this._captureHandler = 0;
        this._presented = false;
        this._dragOrigin = null;
        this._keyboard = null;
        this._geometry = null;
        this._topbar = null;
        this._dragArea = null;
        this._pill = null;
        this._modeBtn = null;
        this._modeIcon = null;
        [this._box.translation_x, this._box.translation_y, this._box.reactive] = this._boxDefaults;
        const monitor = Main.layoutManager.keyboardMonitor;
        if (monitor)
            this._box.width = monitor.width;
    }

    _layout(keyboard) {
        const layout = Main.layoutManager;
        const monitor = layout.keyboardMonitor;
        if (!monitor || !keyboard._currentPage)
            return false;

        if (this._keyboard !== keyboard)
            this._attach(keyboard);

        const suggestions = keyboard._suggestions;
        if (suggestions)
            suggestions.visible = suggestions.get_children().some(child => child.visible);

        // Show pill drag bar in BOTH modes: move in floating, vertical resize in docked.
        this._pill.visible = true;
        this._dragArea.reactive = true;
        this._dragArea.accessible_name = this._floating
            ? 'ลากเพื่อย้ายคีย์บอร์ด'
            : 'ลากขึ้นหรือลงเพื่อปรับความสูงคีย์บอร์ด';

        if (this._floating)
            keyboard.add_style_class_name('osk-editor-floating');
        else
            keyboard.remove_style_class_name('osk-editor-floating');
        for (const [index, style] of SPACING_CLASSES.entries()) {
            if (this._spacing === index)
                keyboard.add_style_class_name(style);
            else
                keyboard.remove_style_class_name(style);
        }
        // The box is only an animation anchor. The keyboard handles input itself.
        this._box.reactive = false;

        const content = keyboard._aspectContainer;
        const [nCols, nRows] = keyboard._currentPage.getRatio();
        // In docked mode, disable AspectContainer horizontal letterboxing so keys
        // stretch 100% edge-to-edge across the entire monitor width.
        if (this._floating)
            content._ratio = nCols / Math.max(1, nRows);
        else
            content._ratio = 100;
        content.queue_relayout();

        const workArea = this._floating ? layout.getWorkAreaForMonitor(layout.keyboardIndex) : monitor;
        const area = workArea?.width > 0 && workArea.height > 0 ? workArea : monitor;
        const margin = this._floating ? Math.min(MARGIN, Math.floor(Math.min(area.width, area.height) / 8)) : 0;
        const availableWidth = area.width - margin * 2;
        const availableHeight = area.height - margin * 2;
        const keyFactor = this._keyScale / 100;
        const targetWidth = this._floating
            ? Math.min(availableWidth, Math.round(820 * keyFactor),
                Math.max(320, Math.round(area.width * 0.64 * keyFactor)))
            : area.width;

        const themeNode = keyboard.peek_theme_node();
        const hPadding = themeNode
            ? themeNode.get_horizontal_padding() +
              themeNode.get_border_width(St.Side.LEFT) +
              themeNode.get_border_width(St.Side.RIGHT)
            : 0;
        const vPadding = themeNode
            ? themeNode.get_vertical_padding() +
              themeNode.get_border_width(St.Side.TOP) +
              themeNode.get_border_width(St.Side.BOTTOM)
            : 0;

        const [contentMinWidth] = content.get_preferred_width(-1);
        const [topbarMinWidth] = this._topbar.get_preferred_width(-1);
        const minWidth = Math.max(contentMinWidth, topbarMinWidth);
        const width = this._floating
            ? Math.ceil(Math.max(targetWidth, minWidth + hPadding))
            : area.width;
        const innerWidth = Math.max(1, width - hPadding);
        const accessories = [this._topbar, suggestions].reduce((height, actor) =>
            height + (actor?.visible ? actor.get_preferred_height(innerWidth)[1] : 0), 0);
        const [minHeight, naturalHeight] = content.get_preferred_height(innerWidth);
        const rowFactor = nRows > 4 ? Math.min(1.20, nRows / 4) : 1;
        const baseDockedHeight = Math.max(1, Math.floor((availableHeight / 3) * rowFactor));
        const maxHeight = Math.max(1, Math.floor(availableHeight * (this._floating
            ? clamp(0.58 * keyFactor, 0.38, 0.72)
            : clamp(0.55 * keyFactor, 0.36, 0.68))));
        const targetHeight = this._floating
            ? Math.min(naturalHeight + accessories + vPadding, maxHeight)
            : Math.min(maxHeight, Math.floor(baseDockedHeight * keyFactor));
        const rawHeight = Math.ceil(Math.max(1, minHeight + accessories + vPadding, targetHeight));
        const height = this._floating
            ? rawHeight
            : Math.min(Math.floor(availableHeight * 0.72), rawHeight);
        const scale = this._floating
            ? Math.min(1, targetWidth / width, maxHeight / height)
            : 1;

        this._box.width = width;
        keyboard.set_size(width, height);
        keyboard.set_scale(scale, scale);
        this._geometry = {
            anchorX: monitor.x,
            anchorY: monitor.y + monitor.height,
            left: area.x + margin,
            top: area.y + margin,
            travelX: Math.max(0, availableWidth - Math.ceil(width * scale)),
            travelY: Math.max(0, availableHeight - Math.ceil(height * scale)),
            height,
            baseDockedHeight,
        };
        this._place();
        if (keyboard._keyboardVisible && !keyboard.get_transition('translation-y'))
            keyboard.translation_y = -height;
        return true;
    }

    _place() {
        const geometry = this._geometry;
        const [relativeX, relativeY] = this._floating ? this._position : [0.5, 1];
        geometry.x = Math.round(geometry.left + geometry.travelX * relativeX);
        geometry.y = Math.round(geometry.top + geometry.travelY * relativeY);
        // GNOME animates the actor upward by its unscaled height from this anchor.
        this._box.translation_x = geometry.x - geometry.anchorX;
        this._box.translation_y = this._presented ? geometry.y + geometry.height - geometry.anchorY : 0;
    }

    _move(dx, dy) {
        if (!this._dragOrigin || !this._floating || !this._geometry)
            return;

        const {x: startX, y: startY} = this._dragOrigin;
        const {left, top, travelX, travelY} = this._geometry;
        const [x, y] = this._position;
        this._position = [travelX ? clamp((startX + dx - left) / travelX, 0, 1) : x,
            travelY ? clamp((startY + dy - top) / travelY, 0, 1) : y];
        this._place();
    }

    _resizeDocked(dy) {
        if (!this._dragOrigin || this._floating || !this._keyboard)
            return;

        const {startHeight, baseHeight} = this._dragOrigin;
        const targetHeight = startHeight - dy;
        const nextScale = clamp(Math.round((targetHeight / Math.max(1, baseHeight)) * 100), 75, 130);
        if (nextScale === this._keyScale)
            return;

        this._keyScale = nextScale;
        this._layout(this._keyboard);
    }
}
