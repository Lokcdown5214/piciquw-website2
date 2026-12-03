// Titik masuk untuk membundel pustaka QR ke browser tanpa CDN.
// Build: bun run build:qr  ->  js/vendor/qrcode.bundle.js
import QRCode from 'qrcode';

// Dipakai js/app.js untuk membuat QR verifikasi tagihan sebagai data URL PNG.
window.PICIQUW_QR = {
    toDataUrl(text, size = 320) {
        return QRCode.toDataURL(String(text || ''), {
            width: size,
            margin: 1,
            errorCorrectionLevel: 'M',
            color: { dark: '#1F2937', light: '#FFFFFF' }
        });
    }
};
