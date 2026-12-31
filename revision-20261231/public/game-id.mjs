// Reconocimiento del juego por la cabecera GBA y trucos preparados.
//
// La cabecera de todo cartucho GBA lleva título (0xA0, 12 bytes),
// código de juego (0xAC, 4 caracteres: juego + región/idioma) y
// versión (0xBC). Con eso se reconoce, por ejemplo, Pokémon Esmeralda
// en inglés (BPEE) o Rojo Fuego en inglés revisión 0 (BPRE, versión 0).
//
// OJO, límite importante: un hack conserva normalmente la cabecera del
// juego base (Quetzal parte de Esmeralda), así que la cabecera NO
// distingue el juego original de un hack. Por eso los trucos preparados
// solo se ofrecen para dos juegos concretos, con códigos corroborados
// en varias fuentes conocidas, y la interfaz avisa de que solo valen
// para el juego original en inglés: en un hack pueden no hacer nada o
// romper la partida. Para el resto, trucos manuales.

export function parseGbaHeader(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (data.length < 0xc0) return null;
  const text = (start, length) => {
    let out = '';
    for (let i = start; i < start + length; i += 1) {
      const byte = data[i];
      if (byte === 0) break;
      out += String.fromCharCode(byte);
    }
    return out.trim();
  };
  return {
    title: text(0xa0, 12),
    gameCode: text(0xac, 4).toUpperCase(),
    makerCode: text(0xb0, 2),
    version: data[0xbc],
  };
}

// Validación de cabecera GBA para la biblioteca (sello 1119): logo de
// Nintendo presente (no ceros ni relleno), byte fijo 0x96 en 0xB2,
// título/código imprimibles y checksum de cabecera correcto. Un hack
// conserva la cabecera del juego base, así que Quetzal pasa igual.
export function validateGbaHeader(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (data.length < 0xc0) return false;
  if (data[0xb2] !== 0x96) return false;
  const logo = data.subarray(0x04, 0xa0);
  const distinct = new Set(logo);
  if (distinct.size < 16) return false; // logo real: patrón variado
  if (logo[0] !== 0x24 || logo[1] !== 0xff || logo[2] !== 0xae || logo[3] !== 0x51) return false;
  const printable = (start, length) => {
    for (let i = start; i < start + length; i += 1) {
      const b = data[i];
      if (b !== 0 && (b < 0x20 || b > 0x7e)) return false;
    }
    return true;
  };
  if (!printable(0xa0, 12) || !printable(0xac, 4) || !printable(0xb0, 2)) return false;
  if (!/[A-Z0-9]{4}/.test(String.fromCharCode(...data.subarray(0xac, 0xb0)))) return false;
  let checksum = 0;
  for (let i = 0xa0; i <= 0xbc; i += 1) checksum = (checksum - data[i]) & 0xff;
  checksum = (checksum - 0x19) & 0xff;
  return data[0xbd] === checksum;
}

const KNOWN_GAMES = {
  BPEE: 'Pokémon Esmeralda (inglés)',
  BPES: 'Pokémon Esmeralda (español)',
  BPRE: 'Pokémon Rojo Fuego (inglés)',
  BPRS: 'Pokémon Rojo Fuego (español)',
  BPGE: 'Pokémon Verde Hoja (inglés)',
  BPGS: 'Pokémon Verde Hoja (español)',
  AXVE: 'Pokémon Rubí (inglés)',
  AXVS: 'Pokémon Rubí (español)',
  AXPE: 'Pokémon Zafiro (inglés)',
  AXPS: 'Pokémon Zafiro (español)',
};

// Trucos preparados: solo donde el código aparece idéntico en varias
// fuentes conocidas y el formato es verificable. El maestro va en el
// mismo truco que sus líneas, como espera el núcleo.
const PREPARED = {
  BPEE: [
    {
      name: 'Caramelos raros en la tienda',
      code: '82005274 0044',
      note: 'El primer objeto de cualquier tienda pasa a ser Caramelo raro (CodeBreaker, sin código maestro).',
    },
    {
      name: 'Master Ball en la tienda',
      code: '82005274 0001',
      note: 'El primer objeto de cualquier tienda pasa a ser Master Ball (CodeBreaker, sin código maestro).',
    },
    {
      name: 'Dinero infinito',
      code: 'D8BAE4D9 4864DCE5\nA86CDBA5 19BA49B3\nA57E2EDE A5AFF3E4\n1C7B3231 B494738C\nC051CCF6 975E8DA1',
      note: 'GameShark con su código maestro incluido.',
    },
    {
      name: 'Atravesar paredes',
      code: '7881A409 E2026E0C\n8E883EFF 92E9660D',
      note: 'GameShark. Úsalo con cuidado: puedes quedarte atrapado fuera del mapa.',
    },
  ],
  // Solo revisión 0 (versión 0 en la cabecera): la revisión 1 usa
  // otras direcciones y estos códigos no le valen.
  'BPRE:0': [
    {
      name: 'Caramelos raros en el PC',
      code: '000014D1 000A\n10044EC8 0007\n82025840 0044',
      note: 'CodeBreaker con su código maestro. Aparecen en el PC (almacenamiento de objetos), primer hueco.',
    },
    {
      name: 'Master Ball en el PC',
      code: '000014D1 000A\n10044EC8 0007\n82025840 0001',
      note: 'CodeBreaker con su código maestro. Aparece en el PC, primer hueco.',
    },
  ],
};

export function identifyGame(header) {
  if (!header?.gameCode) return null;
  const name = KNOWN_GAMES[header.gameCode] || null;
  const preparedKey = header.gameCode === 'BPRE'
    ? `BPRE:${header.version}`
    : header.gameCode;
  const preparedCheats = PREPARED[preparedKey] || [];
  return {
    gameCode: header.gameCode,
    title: header.title || '',
    version: header.version,
    name,
    preparedCheats,
    // Aviso que la interfaz debe enseñar junto a los trucos preparados.
    caution: preparedCheats.length
      ? `Estos trucos son para ${name} original. Si tu archivo es un hack (como Quetzal) con la misma cabecera, no los uses: pueden no funcionar o romper la partida.`
      : null,
  };
}
