"""Tests for the splash-screen browser launcher."""

from types import SimpleNamespace

from pikaraoke.lib.browser import Browser


def _fake_karaoke(**overrides) -> SimpleNamespace:
    defaults = {
        "url": "http://192.168.1.50:5555",
        "port": 5555,
        "is_raspberry_pi": False,
        "log_level": 20,
    }
    defaults.update(overrides)
    return SimpleNamespace(**defaults)


def test_splash_url_uses_loopback_not_the_advertised_url():
    browser = Browser(_fake_karaoke())
    assert browser.splash_url == "http://127.0.0.1:5555/splash"


def test_splash_url_ignores_url_override_and_base_path():
    karaoke = _fake_karaoke(url="https://karaoke.example.com/karaoke", port=5555)
    browser = Browser(karaoke)
    assert browser.splash_url == "http://127.0.0.1:5555/splash"


def test_splash_url_follows_the_configured_port():
    browser = Browser(_fake_karaoke(url="http://192.168.1.50:8080", port=8080))
    assert browser.splash_url == "http://127.0.0.1:8080/splash"


def test_chromium_cmd_omits_webrtc_mdns_override_by_default():
    browser = Browser(_fake_karaoke())
    cmd = browser._build_chromium_cmd("/usr/bin/chromium")
    assert "--disable-features=WebRtcHideLocalIpsWithMdns" not in cmd


def test_chromium_cmd_disables_webrtc_mdns_when_phone_mic_enabled():
    browser = Browser(_fake_karaoke(enable_phone_mic=True))
    cmd = browser._build_chromium_cmd("/usr/bin/chromium")
    assert "--disable-features=WebRtcHideLocalIpsWithMdns" in cmd
