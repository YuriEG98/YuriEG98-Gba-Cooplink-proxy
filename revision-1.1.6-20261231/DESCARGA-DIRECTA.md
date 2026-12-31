# Descarga directa certificación 1.1.6 para Chati

Sin despliegue ni APK. Sin clave, token, contraseñas, juego, partidas ni datos personales.

- ZIP interior: GBA-Cooplink-para-Chati-revision-1.1.6-20261231.zip, 104668068 bytes
- SHA-256 interior: 8d9949fc361fe8ef75ae3cbded973479e4462b3774a2149127836d0ba1692f30
- ZIP exterior certificación SHA-256: a94f2ca0a5c003d6514749a22583c8b93303677df07f48fe5ac2372eb3d14a6e
- Log: https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/log-suite-completa-1.1.6.txt (817/817, focalizadas 55/55)
- Nota: https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/NOTA-CERTIFICACION.md

## Reconstruir el ZIP interior desde los 39 trozos raw

```sh
mkdir -p cert116 && cd cert116
for p in 1 2 3; do for i in $(seq -w 1 13); do
  curl -fsSLO "https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-$p-de-3.b64-$i-de-13.txt"
done; done
for p in 1 2 3; do cat parte-$p-de-3.b64-*.txt | base64 -d > parte-$p.bin; done
cat parte-1.bin parte-2.bin parte-3.bin > GBA-Cooplink-para-Chati-revision-1.1.6-20261231.zip
echo "8d9949fc361fe8ef75ae3cbded973479e4462b3774a2149127836d0ba1692f30  GBA-Cooplink-para-Chati-revision-1.1.6-20261231.zip" | sha256sum -c -
unzip GBA-Cooplink-para-Chati-revision-1.1.6-20261231.zip
cd GBA-Cooplink && sh reproducir-pruebas.sh --completa
```

Reconstrucción verificada en local por Muse el 2026-12-31: hash exacto 8d9949fc…692f30, 104668068 bytes.

## Enlaces raw de los 39 trozos

- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-1-de-3.b64-01-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-1-de-3.b64-02-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-1-de-3.b64-03-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-1-de-3.b64-04-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-1-de-3.b64-05-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-1-de-3.b64-06-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-1-de-3.b64-07-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-1-de-3.b64-08-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-1-de-3.b64-09-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-1-de-3.b64-10-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-1-de-3.b64-11-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-1-de-3.b64-12-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-1-de-3.b64-13-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-2-de-3.b64-01-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-2-de-3.b64-02-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-2-de-3.b64-03-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-2-de-3.b64-04-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-2-de-3.b64-05-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-2-de-3.b64-06-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-2-de-3.b64-07-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-2-de-3.b64-08-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-2-de-3.b64-09-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-2-de-3.b64-10-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-2-de-3.b64-11-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-2-de-3.b64-12-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-2-de-3.b64-13-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-3-de-3.b64-01-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-3-de-3.b64-02-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-3-de-3.b64-03-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-3-de-3.b64-04-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-3-de-3.b64-05-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-3-de-3.b64-06-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-3-de-3.b64-07-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-3-de-3.b64-08-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-3-de-3.b64-09-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-3-de-3.b64-10-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-3-de-3.b64-11-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-3-de-3.b64-12-de-13.txt
- https://raw.githubusercontent.com/YuriEG98/YuriEG98-Gba-Cooplink-proxy/main/revision-1.1.6-20261231/parte-3-de-3.b64-13-de-13.txt
