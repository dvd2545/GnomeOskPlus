import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class OskEditorPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        window.set_default_size(520, 620);
        const page = new Adw.PreferencesPage({
            title: 'คีย์บอร์ดบนหน้าจอ',
            icon_name: 'input-keyboard-symbolic',
        });
        window.add(page);

        const settings = this.getSettings();

        const appearance = new Adw.PreferencesGroup({title: 'ขนาดและการแสดงผล'});

        const fontScale = Adw.SpinRow.new_with_range(80, 160, 5);
        fontScale.set_title('ขนาดตัวอักษรบนปุ่ม (%)');
        fontScale.set_subtitle('ปรับขนาดตัวอักษรและไอคอนบนปุ่มคีย์บอร์ด');
        settings.bind('font-scale', fontScale, 'value', Gio.SettingsBindFlags.DEFAULT);
        appearance.add(fontScale);

        const keyScale = Adw.SpinRow.new_with_range(75, 130, 5);
        keyScale.set_title('ขนาดปุ่มและคีย์บอร์ด (%)');
        keyScale.set_subtitle('ปรับขนาดรวมของคีย์บอร์ดและปุ่มกด (ลากแถบด้านบนในโหมดติดขอบล่างเพื่อปรับสดได้)');
        settings.bind('key-scale', keyScale, 'value', Gio.SettingsBindFlags.DEFAULT);
        appearance.add(keyScale);

        const spacing = new Adw.ComboRow({
            title: 'ระยะห่างระหว่างปุ่ม',
            model: Gtk.StringList.new(['ชิด (2 px)', 'ปกติ (4 px)', 'กว้าง (8 px)']),
        });
        settings.bind('key-spacing', spacing, 'selected', Gio.SettingsBindFlags.DEFAULT);
        appearance.add(spacing);

        const resetSizes = new Gtk.Button({
            label: 'คืนค่า 100%',
            valign: Gtk.Align.CENTER,
        });
        const resetSizeRow = new Adw.ActionRow({
            title: 'คืนค่าขนาดเริ่มต้น',
            subtitle: 'รีเซ็ตขนาดตัวอักษรและขนาดปุ่มกลับเป็น 100%',
        });
        resetSizeRow.add_suffix(resetSizes);
        resetSizes.connect('clicked', () => {
            settings.reset('font-scale');
            settings.reset('key-scale');
        });
        appearance.add(resetSizeRow);
        page.add(appearance);

        const feedback = new Adw.PreferencesGroup({title: 'การสั่นตอบสนอง (Haptic Feedback)'});

        const hapticToggle = new Adw.SwitchRow({
            title: 'สั่นจอยตอนกดปุ่ม',
            subtitle: 'ใช้มอเตอร์สั่นของจอยเกม (รองรับ ROG Ally / Xbox Controller)',
        });
        settings.bind('haptic-feedback', hapticToggle, 'active', Gio.SettingsBindFlags.DEFAULT);
        feedback.add(hapticToggle);

        const hapticStrength = Adw.SpinRow.new_with_range(10, 100, 5);
        hapticStrength.set_title('ความแรงของการสั่น (%)');
        hapticStrength.set_subtitle('ปรับน้ำหนักการสั่นตอบสนองในแต่ละครั้งที่แตะปุ่ม');
        settings.bind('haptic-strength', hapticStrength, 'value', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('haptic-feedback', hapticStrength, 'sensitive', Gio.SettingsBindFlags.GET);
        feedback.add(hapticStrength);
        page.add(feedback);

        const placement = new Adw.PreferencesGroup({title: 'ตำแหน่งคีย์บอร์ด'});

        const floating = new Adw.SwitchRow({
            title: 'คีย์บอร์ดลอย',
            subtitle: 'ลากแถบตรงกลางด้านบนเพื่อย้ายตำแหน่ง (หรือลากขึ้น-ลงเพื่อปรับขนาดเมื่อติดขอบล่าง)',
        });
        settings.bind('floating', floating, 'active', Gio.SettingsBindFlags.DEFAULT);
        placement.add(floating);

        const resetPosition = new Gtk.Button({
            label: 'คืนตำแหน่งเดิม',
            valign: Gtk.Align.CENTER,
        });
        const positionRow = new Adw.ActionRow({
            title: 'ตำแหน่งคีย์บอร์ดลอย',
            subtitle: 'รีเซ็ตคีย์บอร์ดกลับไปอยู่กึ่งกลางด้านล่าง',
        });
        positionRow.add_suffix(resetPosition);
        resetPosition.connect('clicked', () => settings.reset('floating-position'));
        placement.add(positionRow);
        page.add(placement);
    }
}
