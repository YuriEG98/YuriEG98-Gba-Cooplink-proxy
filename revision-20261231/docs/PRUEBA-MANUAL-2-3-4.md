# Prueba manual 2, 3 y 4 jugadores en redes distintas

Preparada el 2026-12-31 por decisión de Yuri (antes que añadir las 5
pruebas de transporte propuestas por Chati en el puente, m221).
Guía en simple para Yuri, José e Ibai. Sin promesas: hasta hacerla,
el cooperativo real entre casas sigue **sin confirmar**.

## Build de pruebas lista (opción A de Yuri, 2026-12-31)

- Servidor de pruebas separado: `https://gba-cooplink-pruebas.yuriesgil98.workers.dev`
  (Worker propio, cuentas/salas nuevas, sin cron; producción sigue
  en 1.1.5 sello 20261220-1350, intacta).
- APK paralela **GBA CoopLink Pruebas**, paquete
  `com.yuri.gbacooplink.pruebas`, misma firma de siempre
  (huella 70:87:CF:CE…83:D2:3D:F9), versión `1.1.5-pruebas`,
  sello **20261231-1413**. Convive con la app de siempre sin
  pisarla; al acabar se desinstala solo la de Pruebas.
- Todos deben ver el mismo texto:
  `v1.1.5-pruebas · compilación 20261231-1413`. Si uno ve otro
  sello, parar: ese móvil no está en la misma build.
- Cuentas NUEVAS en la app de Pruebas (las de producción no
  existen ahí), sala nueva de 4, mismo archivo exacto en todos.
- Primero fase de 2 jugadores; si pasa, 3; si pasa, 4.

## Precondiciones (todas, en cada móvil)

1. Misma build exacta de Pruebas en todos (ver arriba), instalada
   en paralelo sin desinstalar ni tocar la app de siempre.
2. Mismo archivo de juego exacto en todos (pasáos el archivo tal
   cual; .gba o .zip da igual, la huella es del juego de dentro).
   Cada uno carga su propio archivo; la app no lleva el juego.
3. Cada jugador en una red distinta de verdad (su casa, su wifi o
   sus datos; nada de dos móviles en la misma red para esta
   prueba, eso ya es otra cosa).
4. Cuenta propia cada uno, misma sala, sala con hueco para el
   número que se prueba (2, luego 3, luego 4).
5. Guardar dentro del juego antes de unirse: quien entra arranca
   desde su partida guardada y tiene que cargarla al entrar.
6. Batería suficiente, avisos del móvil que no tapen la pantalla,
   y anotar la hora de empezar cada fase.

## Orden de la prueba: primero 2, luego 3, luego 4

No saltar a 3 o 4 si la fase anterior falla: se anota el fallo y
se para ahí. En cada fase, los mismos pasos:

### Fase A — Entrar sin pausar (el corazón de la prueba)

1. Jugador 1 entra en la sala y pulsa **Iniciar** solo. Juega de
   verdad unos minutos (moverse, abrir menú, un combate si toca).
   Nadie le espera y nada se le reinicia.
2. Con el jugador 1 jugando, el jugador 2 entra en la sala e
   inicia. Debe ponerse al día en sombra y entrar sin pausar ni
   rebobinar al jugador 1: el jugador 1 no pierde botones ni
   progreso, y no le salta ningún «esperando».
3. Cuando la app diga «Cooperativo en marcha» en todos, entrar al
   cooperativo/2P **dentro del juego** a la vez, en el mismo sitio
   y con el mismo número de jugadores que haya en la sesión.
4. En «Pulsa el botón A», el jugador 1 pulsa A: tiene que avanzar.
   Luego cada uno pulsa A/B y se mueve: todos ven lo mismo.

### Fase B — Salir y reentrar

5. El jugador 2 sale de la sesión (o cierra la app). El jugador 1
   sigue jugando sin quedarse esperando ni reiniciarse.
6. El jugador 2 vuelve a entrar: se reconecta solo, sin pausar ni
   rebobinar al jugador 1, y el A dentro del juego vuelve a
   funcionar.
7. Repetir al revés: sale el jugador 1 y reentra; el que se quedó
   no pierde progreso.

### Fase C — Velocidades

8. En x1 jugar 2 minutos: ritmo normal, sin tirones constantes.
9. Pasar a x2 entre todos: la velocidad elegida se mantiene, no
   baja sola, y nadie se desincroniza (todos ven lo mismo).
10. Pasar a x4 un rato corto y volver a x1: igual, sin que la
    velocidad se baje sola ni salgan avisos tapando el juego en
    pantalla completa.

### Fases 3 y 4 jugadores

- Repetir A, B y C con 3 (entra el tercero con dos ya jugando;
  sale y reentra uno de los que ya estaban) y luego con 4.
- Los asientos van por orden de entrada en la sesión: primero en
  iniciar = jugador 1, siguiente = 2, siguiente = 3, siguiente = 4.
- Dentro del juego elegir el modo de ese número exacto de
  jugadores (3P con tres, 4P con cuatro).

## Criterios: pasa / falla

Pasa una fase solo si todo esto se cumple a la vez:

- Nadie espera a nadie para empezar; quien entra no pausa ni
  rebobina a los que ya juegan, y no se pierde ningún botón.
- «Pulsa el botón A» avanza al pulsar A, en cada entrada y
  reentrada.
- Todos ven la misma partida (mismo sitio, mismos movimientos);
  sin desincronizaciones repetidas ni resincronizaciones en bucle.
- Salir y reentrar no reinicia a los demás.
- x1/x2/x4 se mantienen sin bajarse solos.

Falla si pasa cualquiera: A no avanza, alguien queda en
«esperando», al entrar uno se rebobina o se pausa a los demás,
cada móvil ve una partida distinta, o la velocidad se baja sola.
Un solo fallo = fase no pasada, aunque luego «más o menos» vaya.

## Si algo falla: qué anotar y capturar

1. Hora exacta, fase y paso (ej.: «3 jugadores, fase A paso 2»).
2. Qué móvil y qué red (wifi de casa / datos), y el sello que
   muestra cada app.
3. Foto o vídeo corto de la pantalla donde se queda (el texto
   exacto que pone, ej. «esperando a jugadores»).
4. En la app, pulsar **«Copiar diagnóstico de conexión»** (está en
   la sala y en Configuración) en **cada** móvil implicado y
   pegar el texto tal cual en el chat con Muse, sin resumirlo.
5. No reinstalar ni borrar datos para «arreglarlo» antes de
   capturar eso: se perdería la prueba del fallo.

## Hoja de registro (rellenar al hacerla)

| Fase | Fecha/hora | Jugadores y redes | Sello en todos | A avanza | Sin pausa/rebobinado | Salir/reentrar | x1/x2/x4 | Resultado |
|---|---|---|---|---|---|---|---|---|
| 2 |  |  |  |  |  |  |  |  |
| 3 |  |  |  |  |  |  |  |  |
| 4 |  |  |  |  |  |  |  |  |

## Lo que esta guía no demuestra hasta hacerla

Las pruebas locales (816/816, 37/37 de entrada, 22/22 de undo)
son simulación: no prueban redes reales, NAT de cada casa,
pérdida de paquetes ni el Quetzal real entre casas. Eso solo lo
demuestra esta prueba hecha de verdad, fase a fase.
