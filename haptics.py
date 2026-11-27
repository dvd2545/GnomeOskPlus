#!/usr/bin/env python3
"""Lightweight persistent EV_FF haptic pulse helper for ROG Ally / Xbox controllers."""

import fcntl
import glob
import os
import struct
import sys
import threading

EV_FF = 0x15
FF_RUMBLE = 0x50
EVIOCSFF = 0x40304580
EVIOCRMFF = 0x40044581
PULSE_MS = 45
PREFERRED_KEYWORDS = ('handheld daemon', 'xbox', 'x-box', 'controller', 'gamepad', 'rog')


def has_ff_rumble(sys_event_dir):
    try:
        with open(os.path.join(sys_event_dir, 'device', 'capabilities', 'ff'), 'r') as fh:
            words = fh.read().strip().split()
    except OSError:
        return False
    if not words:
        return False
    # Bitmask words are ordered MSB-first; FF_RUMBLE is bit 0x50 (80).
    bits = 0
    for word in words:
        bits = (bits << 64) | int(word, 16)
    return bool(bits & (1 << FF_RUMBLE))


def read_device_name(sys_event_dir):
    try:
        with open(os.path.join(sys_event_dir, 'device', 'name'), 'r') as fh:
            return fh.read().strip()
    except OSError:
        return ''


def find_haptic_device():
    candidates = []
    for sys_dir in sorted(glob.glob('/sys/class/input/event*')):
        if not has_ff_rumble(sys_dir):
            continue
        dev_path = os.path.join('/dev/input', os.path.basename(sys_dir))
        if not os.access(dev_path, os.R_OK | os.W_OK):
            continue
        name = read_device_name(sys_dir).lower()
        priority = 0 if any(kw in name for kw in PREFERRED_KEYWORDS) else 1
        candidates.append((priority, dev_path))
    candidates.sort()
    return candidates[0][1] if candidates else None


class HapticMotor:
    def __init__(self, initial_strength=55):
        self.fd = None
        self.effect_id = -1
        self.strength = max(10, min(100, int(initial_strength)))
        self._lock = threading.Lock()
        self._stop_timer = None

    def _cancel_timer_locked(self):
        if self._stop_timer is not None:
            self._stop_timer.cancel()
            self._stop_timer = None

    def _write_ff_locked(self, value):
        if self.fd is None or self.effect_id < 0:
            return False
        # struct input_event on 64-bit Linux: timeval (16B) + u16 type + u16 code + s32 value
        event = struct.pack('<qqHHi', 0, 0, EV_FF, self.effect_id, value)
        os.write(self.fd, event)
        return True

    def _stop_pulse(self):
        with self._lock:
            self._stop_timer = None
            if self.fd is not None and self.effect_id >= 0:
                try:
                    self._write_ff_locked(0)
                except OSError:
                    self._close_locked()

    def _close_locked(self):
        self._cancel_timer_locked()
        if self.fd is not None:
            if self.effect_id >= 0:
                try:
                    self._write_ff_locked(0)
                except OSError:
                    pass
                try:
                    fcntl.ioctl(self.fd, EVIOCRMFF, self.effect_id)
                except OSError:
                    pass
            try:
                os.close(self.fd)
            except OSError:
                pass
        self.fd = None
        self.effect_id = -1

    def close(self):
        with self._lock:
            self._close_locked()

    def _upload_effect_locked(self):
        if self.fd is None:
            return False
        ratio = max(0.1, min(1.0, self.strength / 100.0))
        weak = int(0xFFFF * ratio)
        strong = int(0x8888 * ratio)
        # struct ff_effect (48 bytes on 64-bit Linux):
        # u16 type, s16 id, u16 direction, trigger(u16,u16), replay(u16,u16), 2B pad, u16 strong, u16 weak, 28B pad
        buf = bytearray(struct.pack('<HhHHHHH2xHH28x',
                                    FF_RUMBLE, self.effect_id, 0, 0, 0,
                                    PULSE_MS, 0, strong, weak))
        try:
            fcntl.ioctl(self.fd, EVIOCSFF, buf)
            self.effect_id = struct.unpack_from('<h', buf, 2)[0]
            return self.effect_id >= 0
        except OSError:
            self._close_locked()
            return False

    def _ensure_ready_locked(self):
        if self.fd is not None and self.effect_id >= 0:
            return True
        self._close_locked()
        dev_path = find_haptic_device()
        if not dev_path:
            return False
        try:
            self.fd = os.open(dev_path, os.O_RDWR | os.O_NONBLOCK)
        except OSError:
            self.fd = None
            return False
        return self._upload_effect_locked()

    def set_strength(self, value):
        with self._lock:
            self.strength = max(10, min(100, int(value)))
            if self.fd is not None:
                self._upload_effect_locked()

    def tap(self):
        with self._lock:
            if not self._ensure_ready_locked():
                return
            try:
                self._write_ff_locked(1)
            except OSError:
                # Device may have re-enumerated after sleep or daemon restart; retry once.
                self._close_locked()
                if not self._ensure_ready_locked():
                    return
                try:
                    self._write_ff_locked(1)
                except OSError:
                    self._close_locked()
                    return
            self._cancel_timer_locked()
            self._stop_timer = threading.Timer(PULSE_MS / 1000.0, self._stop_pulse)
            self._stop_timer.daemon = True
            self._stop_timer.start()


def main():
    initial_strength = 55
    if len(sys.argv) > 1:
        try:
            initial_strength = int(sys.argv[1])
        except ValueError:
            pass

    motor = HapticMotor(initial_strength)
    try:
        while True:
            raw_line = sys.stdin.readline()
            if not raw_line:
                break
            line = raw_line.strip()
            if not line:
                continue
            if line == 'tap':
                motor.tap()
            elif line.startswith('strength '):
                try:
                    motor.set_strength(int(line.split()[1]))
                except (IndexError, ValueError):
                    pass
            elif line == 'quit':
                break
    finally:
        motor.close()


if __name__ == '__main__':
    main()
