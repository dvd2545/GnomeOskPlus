# GnomeOskPlus

GNOME Shell 51 extension สำหรับคีย์บอร์ดบนหน้าจอแบบลอยหรือชิดขอบล่าง พร้อมหน้าตั้งค่า การปรับขนาด/ระยะห่างปุ่ม การสลับภาษา ปุ่มลูกศร และ haptic feedback สำหรับ gamepad ที่รองรับ Linux force feedback

## ความต้องการ

- GNOME Shell 51
- Python 3 (ใช้สำหรับ haptic feedback)
- `glib-compile-schemas`

## ติดตั้ง

```bash
git clone https://github.com/dvd2545/GnomeOskPlus.git
cd GnomeOskPlus
glib-compile-schemas schemas

extension_dir="$HOME/.local/share/gnome-shell/extensions/osk-layout-editor@local"
mkdir -p "$extension_dir"
cp -a extension.js panel.js prefs.js stylesheet.css haptics.py metadata.json schemas "$extension_dir/"

gnome-extensions enable osk-layout-editor@local
```

หลังติดตั้ง ให้ log out แล้ว log in ใหม่หาก extension ยังไม่ปรากฏใน GNOME Extensions

## ไฟล์หลัก

- `extension.js` — entry point ของ GNOME Shell extension
- `panel.js` — UI และการทำงานของคีย์บอร์ด
- `prefs.js` — หน้าตั้งค่า
- `stylesheet.css` — รูปแบบหน้าตา
- `haptics.py` — haptic feedback ผ่าน Linux input force feedback
- `metadata.json` — ข้อมูลและเวอร์ชัน GNOME Shell ที่รองรับ
- `schemas/` — GSettings schema และไฟล์ schema ที่ compile แล้ว

## หมายเหตุเรื่อง haptic feedback

ผู้ใช้ต้องมีสิทธิ์อ่านและเขียนอุปกรณ์ gamepad ที่ `/dev/input/event*` มิฉะนั้นคีย์บอร์ดยังทำงานได้ตามปกติ แต่จะไม่มีแรงสั่น
