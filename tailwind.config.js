/**
 * Konfigurasi build CSS Tailwind.
 *
 * Sebelumnya tema ini ada di js/tailwind-config.js dan dibaca oleh CDN
 * cdn.tailwindcss.com saat halaman dibuka. Sekarang dibaca saat build
 * (`bun run build:css`) dan hasilnya berupa file statis css/tailwind.css.
 *
 * Tema (warna lilac/tosca + font) sengaja sama persis dengan versi lama
 * supaya tampilan tidak berubah.
 */
module.exports = {
    content: ['./index.html', './js/**/*.js'],
    theme: {
        extend: {
            fontFamily: {
                sans: ['"Plus Jakarta Sans"', 'sans-serif'],
                display: ['"Nunito"', 'sans-serif']
            },
            colors: {
                lilac: {
                    50: '#FAF6FF',
                    100: '#F3E8FF',
                    200: '#E5D1FF',
                    300: '#D1B0FF',
                    400: '#B889F8',
                    500: '#9F67EC',
                    600: '#8549D6',
                    700: '#6D35B8'
                },
                tosca: {
                    50: '#EFFDF9',
                    100: '#D7F9F0',
                    200: '#AEF2E1',
                    300: '#76E4CA',
                    400: '#42CEB0',
                    500: '#21B395',
                    600: '#159179'
                }
            }
        }
    }
};
