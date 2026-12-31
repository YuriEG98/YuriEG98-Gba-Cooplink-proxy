# Ideas GBA CoopLink — estado tras la 1.1.5 (2026-12-19)

Yuri revisó las ideas una a una y pidió meter en la 1.1.4 lo más
importante, guardando el resto para versiones siguientes, poco a poco.
Todo vale para todos los jugadores por igual, no solo para José.
Sin resúmenes de lo que ha hecho el compañero en su partida.

## Metido en la 1.1.4
Estoy listo + estado de cada jugador (1, 112), copias automáticas cada
5/10 min con restauración manual (2), semáforo con número (3, 39),
reconexión con reintentos (4, 42), espera sin cerrar (44), avisos según
falle tu internet/servidor/compañero (43), aviso si empeora (40),
prueba de conexión (38), recordatorio de guardar (5), pausa
sincronizada (9) y frase «¿Pausamos?» (123), objetivo (14) y nota
automática con fecha/foto local (15), aviso al empezar a jugar con hora
(18), enviar problema a Muse (20, 110), copias antiguas en la nube y
restaurar por fecha (25, 26), importar/exportar estados (28), aviso de
nube distinta con fechas (32, ya existía el conflicto), guardado de
emergencia (33), comprobar partida importada (34), botones táctiles que
se mueven (52) y tamaño por botón (53), prueba de mando (54), ahorro de
batería (61), letras grandes (62), fijar sala (68), cambiar código (69),
expulsar invitado (70), espacio usado (75), región/idioma (77), color
por jugador (78), qué ha cambiado (79, 80), no molestar (85), config de
sala guardada (86), tiempo juntos (91), logros propios (92), enviar
captura al compañero (96), confirmar al salir sin guardar (101, botón
atrás), recuperar última sesión (102), batería baja (103), datos
móviles (105), solo wifi opcional (106), calidad por sala (107, en el
informe y semáforo), prueba del cable sin compañero (108), ayuda simple
(109), nombre de sala «Pokémon Quetzal Coop» (114), ajustes en la
cuenta (120), volumen/tamaño por juego (122), hora en esquina (124),
atrás pregunta (125), orientación al jugar (126, parcial: el juego en
horizontal con pantalla completa; menús en vertical), aviso de mando
con nombre (128), copia al salir (129), «Guardado» claro (133).
**Salas de 2 a 4 jugadores** (aprobado después, misma 1.1.4): tamaño al
crear y al editar, deviceId 0-3, relé para todos, presencia/listo/
pausa/avisos para todos y «siempre juntos» según el tamaño elegido.
Driver SIO extendido a 4 con agregación en el padre y paquete RESULT;
probado con ROM sintética en nativo y WASM con 2, 3 y 4 instancias.

## Para versiones siguientes (duda / opcional / puede ser)
12 aviso de avance rápido/rebobinar (le da igual), 13 modo partida
seria (sin más), 41 historial de cortes (duda, wifi del móvil),
45 aviso de versión antigua del compañero (puede ser), 55 perfil por
mando (le da igual), 59 contador de fotogramas (puede ser),
81 ver pantalla del compañero opcional apagada, 82 modo espectador
(aprobado pero aplazado para no romper salas de 4), 84 sonido suave
(puede ser), 87 duplicar sala / 88 archivar / 89 buscar sala /
90 quién creó y última vez (duda), 93-95 capturas automáticas/álbum/
últimos 30 s (duda por espacio), 100 atajo salir pantalla completa
(puede ser, sin tapar botones), 104 aviso de calentamiento (sin API
fiable en WebView: aplazado honesto), 111 botón de pánico (duda),
115 jugar sin conexión y sincronizar luego (puede ser), 135 batería
del mando (puede ser), 141 nombre del compañero mediano (puede ser),
144 aviso si lleva días sin entrar (puede ser), 145 modo noche
automático (puede ser).

## Descartado por Yuri (no meter)
6 cuenta atrás, 7 comprobación previa obligatoria, 8 aviso de archivo
distinto (ya existe en la sala), 10 reinicio sincronizado, 11 cambiar
jugador 1/2, 16 recordatorio de sesión, 17 aviso de listo al móvil,
19 historial de sesiones, 27 copia completa en un archivo, 29 nombre a
estados, 30 perfiles en la sala, 31 papelera, 48 solo mando, 56
sensibilidad sticks, 57 vibración del mando, 58 bloquear rotación,
60 filtros, 71 pasar propiedad, 72-74 y 76 biblioteca avanzada,
83 frases personalizadas, 97 zurdo, 98 botones transparentes del todo,
99 vibración A/B distinta, 113 invitar con un toque, 116-119, 121 abrir
directo en la sala, 127 silenciar rápido, 131 foto de fondo, 132 tiempo
de sesión en esquina, 134 repetir frase, 136 pausa si se desconecta,
137 mapa de botones, 140 cambiar nombre al compañero, 142 foto del
último sitio, 143 captura al momento (la 96 sí quedó), beta clásica
retirada de momento.


## Metido en la 1.1.5 (pedido por Yuri el 2026-12-19)
Lockstep determinista (cada móvil ejecuta todas las consolas, botones
por frame con retraso según ping, pausa si llega tarde), comprobación
previa (versión/juego exacto/ping), detección de desincronización y
resincronización con estado completo, modo espectador (82, ya no
aplazado), chat de voz, guardar/cargar estado entre todos, exportar
todo en un archivo e importar todo, diagnóstico copiable, WebRTC
directo con respaldo WebSocket. Arreglado importar juegos (regresión
1.1.4). Sin TURN de pago: si WebRTC directo no atraviesa un router, se
usa el WebSocket de la sala.

## Metido en la 1.1.5 republicada (2026-12-19, excepción de Yuri)
Ideas tomadas de la 1.1.6 externa tras revisarla: redundancia de
botones (últimos 16 frames en cada paquete), copia automática de la
partida antes del coop, resincronización automática tras 6 s de espera
(con tope de intentos) y diagnóstico descargable como archivo. Mismo
número 1.1.5 por excepción expresa: el aviso automático no salta,
instalar desde el enlace directo encima.
