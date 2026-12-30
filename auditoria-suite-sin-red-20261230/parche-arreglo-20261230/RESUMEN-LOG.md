# Resumen del log de --completa (paquete nuevo con arreglo)

- Comando: `npm_config_registry=http://127.0.0.1:9/ sh reproducir-pruebas.sh --completa` desde extracción limpia del ZIP nuevo, simulando sin red (registro npm en dirección muerta; instalación con `npm ci --offline` desde la caché incluida).
- Node: v24.22.1 (requisito declarado para la suite completa: >=22.19.0).
- Caché npm offline: 171 archivos, SHA-256 verificados por el script.
- Focalizadas: tests 45 / pass 45 / fail 0 / skipped 0. RESULTADO: focalizadas 45/45 reproducidas.
- Suite completa: tests 806 / pass 806 / fail 0 / skipped 0. RESULTADO: suite completa reproducida sin red: tests 806 / pass 806 / fail 0 / skipped 0.
- Código de salida: 0. Sintéticos de dist/ y apk-data.mjs borrados al terminar.
- ZIP nuevo: GBA-Cooplink-para-Chati-suite-sin-red-arreglo-20261230.zip, 104.523.863 bytes, SHA-256 614cb76f6743e83358f86a055cdf09db147972a654da8b7bc414b7b5b276059d, 2.567 entradas, testzip sin errores, sin carpetas private/ ni archivos de contraseña, clave, token, .env, juego ni partidas.
