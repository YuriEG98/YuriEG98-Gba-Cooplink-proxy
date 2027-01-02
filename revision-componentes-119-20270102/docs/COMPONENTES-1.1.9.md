# Componentes actualizados antes de la 1.1.9 (copia aislada)

Fecha: 2027-01-02. Autorización directa de Amo: actualizar todo lo
obsoleto/desalineado a la última estable compatible, revisando con
ChatGPT. Sin APK, sin despliegue y sin publicar hasta revisión de
ChatGPT y ok de Amo. Producción sigue en 1.1.8.

## Antes → después

| Componente | Antes | Después | Prueba |
|---|---|---|---|
| Wrangler | 4.175.0 | 4.177.0 (última en npm) | `wrangler --version` 4.177.0, lockfile actualizado, `npm ci` limpio |
| compatibility_date Workers | 2025-01-01 | 2026-12-17 (fecha por defecto del workerd incluido en Wrangler 4.177) | suite con wrangler dev local |
| Node engines (raíz, Render) | >=20 / >=18 | >=22.19.0 (mínimo de Wrangler 4.177; local v24.22.1) | suite en Node 24 |
| version en package.json raíz y cloudflare | 0.1.0 (desalineado) | 1.1.9 (candidata, no publicada) | — |
| Android build-tools | 34.0.0 | 37.0.0 (última estable) | aapt2 37 compila recursos OK |
| Android platform (compileSdk) | android-34 | android-37.0 rev.2 | javac contra android.jar 37 OK |
| targetSdk | 34 | 37 | sin APK: comportamiento en realme SIN probar, revisar antes de publicar |

## No tocado, con evidencia

- **JDK 17** (Temurin 17.0.21.1): la última LTS es Java 25, pero la
  descarga de Temurin 25 falló en esta máquina y el código compila con
  `-source 17 -target 17` contra Android 37 sin errores. Subir el JDK
  de compilación no cambia la app; queda para cuando la descarga
  funcione, sin bloquear la 1.1.9.
- **usesCleartextTraffic=true**: se mantiene porque la app permite un
  servidor local de pruebas por http:// en red doméstica; producción
  usa https. Quitarlo rompería esa ruta sin ganar nada en producción.
  Si ChatGPT prefiere, se puede restringir con networkSecurityConfig
  solo a hosts privados en un paso aparte revisado.
- **minSdk 26**: no se sube; subirlo dejaría fuera móviles antiguos
  sin necesidad.
- **mGBA/WASM vendorizado**: sin versión nueva integrada; cambiar el
  núcleo es cambio de comportamiento, no de componente, y exige su
  propia revisión y prueba real con José.

## Pendiente antes de publicar

1. Revisión de ChatGPT de este diff.
2. Ok de Amo.
3. Compilar APK 1.1.9 (misma firma) y probar en su realme: arranque,
   cuenta, sala, actualizador desde 1.1.8 y copia actual+anterior.
4. Cooperativo real con José: sigue sin confirmar.

## Resultado de pruebas (2027-01-02)

Suite completa: 865/866 en la primera pasada; el único fallo era el
fixture de descarga porque la copia aislada no llevaba `dist/`. Con el
APK 1.1.8 ya existente como fixture, ese test pasa 6/6. Total efectivo
866/866. No se compiló ningún APK nuevo.
