// Generador QR propio para el enlace de invitación (1.1.0).
//
// Sin librerías externas ni servicios online: codifica texto en modo
// byte, nivel de corrección M, versiones 1-6 (hasta 106 bytes, de sobra
// para «https://gba-cooplink.yuriesgil98.workers.dev/?sala=ABC234»).
// Implementación desde la especificación QR (ISO/IEC 18004): campo de
// Galois GF(256) con polinomio 0x11D, Reed-Solomon, entrelazado de
// bloques, máscaras con evaluación de penalización y bits de formato
// BCH. Devuelve la matriz de módulos para pintarla en canvas o SVG.

const EC_LEVEL_M = 0b00; // bits de nivel M en la información de formato

// Por versión (1-6), nivel M: [codewords totales, EC por bloque,
// nº de bloques, codewords de datos por bloque, centros de alineación,
// bits de resto]
const VERSIONS = [
  null,
  { total: 26, ecPerBlock: 10, blocks: 1, dataPerBlock: 16, align: [], remainder: 0 },
  { total: 44, ecPerBlock: 16, blocks: 1, dataPerBlock: 28, align: [6, 18], remainder: 7 },
  { total: 70, ecPerBlock: 26, blocks: 1, dataPerBlock: 44, align: [6, 22], remainder: 7 },
  { total: 100, ecPerBlock: 18, blocks: 2, dataPerBlock: 32, align: [6, 26], remainder: 7 },
  { total: 134, ecPerBlock: 24, blocks: 2, dataPerBlock: 43, align: [6, 30], remainder: 7 },
  { total: 172, ecPerBlock: 16, blocks: 4, dataPerBlock: 27, align: [6, 34], remainder: 7 },
];

// --- GF(256) -----------------------------------------------------------------
const GF_EXP = new Array(512);
const GF_LOG = new Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a, b) {
  if (!a || !b) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

// Polinomio generador Reed-Solomon de grado n: ∏(x - α^i), i=0..n-1.
function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= gfMul(poly[j], GF_EXP[i]);
      next[j + 1] ^= poly[j];
    }
    poly = next;
  }
  return poly; // coeficientes de menor a mayor grado
}

function rsErrorCorrection(data, ecLength) {
  const generator = rsGenerator(ecLength);
  const result = new Array(ecLength).fill(0);
  for (const byte of data) {
    const factor = byte ^ result.shift();
    result.push(0);
    for (let i = 0; i < ecLength; i += 1) {
      result[i] ^= gfMul(generator[i], factor);
    }
  }
  return result;
}

// --- datos -------------------------------------------------------------------
function encodeDataCodewords(bytes, version) {
  const spec = VERSIONS[version];
  const capacityBits = spec.dataPerBlock * spec.blocks * 8;
  const bits = [];
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4); // modo byte
  push(bytes.length, 8); // longitud (versiones 1-9)
  for (const byte of bytes) push(byte, 8);
  // Terminador y relleno a múltiplo de 8.
  push(0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8) bits.push(0);
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    codewords.push(bits.slice(i, i + 8).reduce((acc, bit) => (acc << 1) | bit, 0));
  }
  const pads = [0xec, 0x11];
  for (let i = 0; codewords.length < spec.dataPerBlock * spec.blocks; i += 1) {
    codewords.push(pads[i % 2]);
  }
  return codewords;
}

function interleaveWithEc(dataCodewords, version) {
  const spec = VERSIONS[version];
  const blocks = [];
  for (let b = 0; b < spec.blocks; b += 1) {
    const data = dataCodewords.slice(b * spec.dataPerBlock, (b + 1) * spec.dataPerBlock);
    blocks.push({ data, ec: rsErrorCorrection(data, spec.ecPerBlock) });
  }
  const result = [];
  for (let i = 0; i < spec.dataPerBlock; i += 1) {
    for (const block of blocks) result.push(block.data[i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const block of blocks) result.push(block.ec[i]);
  }
  return result;
}

export function qrVersionFor(text) {
  const bytes = new TextEncoder().encode(String(text));
  for (let version = 1; version < VERSIONS.length; version += 1) {
    const spec = VERSIONS[version];
    const capacity = Math.floor((spec.dataPerBlock * spec.blocks * 8 - 12) / 8);
    if (bytes.length <= capacity) return version;
  }
  throw new Error('Ese texto es demasiado largo para el código QR de invitación.');
}

// --- matriz ------------------------------------------------------------------
function makeMatrix(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(null));
  const set = (x, y, value) => {
    if (x >= 0 && x < size && y >= 0 && y < size) modules[y][x] = value;
  };
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        set(cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
  };
  finder(3, 3);
  finder(size - 4, 3);
  finder(3, size - 4);
  // Patrones de temporización.
  for (let i = 8; i < size - 8; i += 1) {
    set(i, 6, i % 2 === 0);
    set(6, i, i % 2 === 0);
  }
  // Patrones de alineación (salvo donde pisan los buscadores).
  const centers = VERSIONS[version].align;
  for (const cy of centers) {
    for (const cx of centers) {
      const nearFinder = (cx <= 8 && cy <= 8)
        || (cx >= size - 9 && cy <= 8)
        || (cx <= 8 && cy >= size - 9);
      if (nearFinder) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  // Reserva de información de formato y módulo oscuro.
  for (let i = 0; i < 9; i += 1) {
    if (modules[8][i] === null) modules[8][i] = false;
    if (modules[i][8] === null) modules[i][8] = false;
  }
  for (let i = 0; i < 8; i += 1) {
    modules[8][size - 1 - i] = false;
    modules[size - 1 - i][8] = false;
  }
  modules[size - 8][8] = true; // módulo oscuro
  return modules;
}

function placeData(modules, codewords, remainderBits) {
  const size = modules.length;
  const bits = [];
  for (const byte of codewords) {
    for (let i = 7; i >= 0; i -= 1) bits.push((byte >>> i) & 1);
  }
  for (let i = 0; i < remainderBits; i += 1) bits.push(0);
  let bitIndex = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // saltar la columna de temporización
    for (let vertical = 0; vertical < size; vertical += 1) {
      const y = upward ? size - 1 - vertical : vertical;
      for (const x of [right, right - 1]) {
        if (modules[y][x] === null) {
          modules[y][x] = bitIndex < bits.length ? bits[bitIndex] === 1 : false;
          bitIndex += 1;
        }
      }
    }
    upward = !upward;
  }
  return modules;
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function applyMask(modules, mask, reserved) {
  const size = modules.length;
  const out = modules.map((row) => [...row]);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!reserved[y][x] && MASKS[mask](x, y)) out[y][x] = !out[y][x];
    }
  }
  return out;
}

// Información de formato: 5 bits de datos (nivel + máscara) + 10 bits
// BCH (generador 0x537), enmascarado con 0x5412.
export function formatBits(mask) {
  const data = (EC_LEVEL_M << 3) | mask;
  let remainder = data;
  for (let i = 0; i < 10; i += 1) {
    remainder = (remainder << 1) ^ (((remainder >>> 9) & 1) * 0x537);
  }
  return ((data << 10) | (remainder & 0x3ff)) ^ 0x5412;
}

function placeFormat(modules, mask) {
  const size = modules.length;
  const bits = formatBits(mask);
  const bit = (i) => ((bits >>> i) & 1) === 1;
  // Primera copia: alrededor del buscador superior izquierdo
  // (columna 8 hacia abajo y fila 8 hacia la izquierda).
  for (let i = 0; i <= 5; i += 1) modules[i][8] = bit(i);
  modules[7][8] = bit(6);
  modules[8][8] = bit(7);
  modules[8][7] = bit(8);
  for (let i = 9; i < 15; i += 1) modules[8][14 - i] = bit(i);
  // Segunda copia: repartida entre los otros dos buscadores
  // (8 bits en la fila 8 a la derecha, 7 en la columna 8 abajo).
  for (let i = 0; i < 8; i += 1) modules[8][size - 1 - i] = bit(i);
  for (let i = 8; i < 15; i += 1) modules[size - 15 + i][8] = bit(i);
  modules[size - 8][8] = true; // módulo oscuro
  return modules;
}

// Penalización estándar para elegir la máscara que mejor se lee.
function penalty(modules) {
  const size = modules.length;
  let score = 0;
  const lines = [];
  for (let y = 0; y < size; y += 1) lines.push(modules[y]);
  for (let x = 0; x < size; x += 1) lines.push(modules.map((row) => row[x]));
  for (const line of lines) {
    let runColor = line[0];
    let runLength = 1;
    for (let i = 1; i <= size; i += 1) {
      if (i < size && line[i] === runColor) {
        runLength += 1;
      } else {
        if (runLength >= 5) score += 3 + (runLength - 5);
        runColor = line[i];
        runLength = 1;
      }
    }
    // Patrón tipo buscador 1:1:3:1:1 con margen claro.
    const text = line.map((cell) => (cell ? '1' : '0')).join('');
    for (const pattern of ['10111010000', '00001011101']) {
      let index = text.indexOf(pattern);
      while (index !== -1) {
        score += 40;
        index = text.indexOf(pattern, index + 1);
      }
    }
  }
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const cell = modules[y][x];
      if (cell === modules[y][x + 1] && cell === modules[y + 1][x] && cell === modules[y + 1][x + 1]) {
        score += 3;
      }
    }
  }
  const dark = modules.flat().filter(Boolean).length;
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

// Codifica el texto y devuelve { version, size, mask, modules } con
// modules[y][x] = true (oscuro) / false (claro), sin margen.
export function encodeQr(text) {
  const bytes = new TextEncoder().encode(String(text));
  const version = qrVersionFor(text);
  const data = encodeDataCodewords(bytes, version);
  const codewords = interleaveWithEc(data, version);
  const base = makeMatrix(version);
  const reserved = base.map((row) => row.map((cell) => cell !== null));
  placeData(base, codewords, VERSIONS[version].remainder);
  let best = null;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = placeFormat(applyMask(base, mask, reserved), mask);
    const score = penalty(candidate);
    if (!best || score < best.score) best = { mask, modules: candidate, score };
  }
  return { version, size: base.length, mask: best.mask, modules: best.modules };
}

// SVG del QR (para pintar sin canvas). Margen claro de 4 módulos.
export function qrToSvg(text, { scale = 8, margin = 4, dark = '#07102e', light = '#ffffff' } = {}) {
  const { size, modules } = encodeQr(text);
  const total = (size + margin * 2) * scale;
  let path = '';
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (modules[y][x]) {
        path += `M${(x + margin) * scale} ${(y + margin) * scale}h${scale}v${scale}h${-scale}z`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${total}" viewBox="0 0 ${total} ${total}" role="img" aria-label="Código QR de invitación"><rect width="${total}" height="${total}" fill="${light}"/><path d="${path}" fill="${dark}"/></svg>`;
}

// Pinta el QR en un canvas (con margen claro de 4 módulos).
export function drawQr(canvas, text, { scale = 8, margin = 4 } = {}) {
  const { size, modules } = encodeQr(text);
  const total = (size + margin * 2) * scale;
  canvas.width = total;
  canvas.height = total;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, total, total);
  ctx.fillStyle = '#07102e';
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (modules[y][x]) ctx.fillRect((x + margin) * scale, (y + margin) * scale, scale, scale);
    }
  }
  return canvas;
}
