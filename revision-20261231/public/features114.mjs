// Funciones 1.1.4: lógica pura comprobable sin navegador.
export const CHANGELOG_114 = [
 'Botón Estoy listo y punto de estado de cada jugador.',
 'Semáforo de conexión con número de retraso y prueba antes de jugar.',
 'Reconnexión automática si internet se corta un momento.',
 'Copias automáticas de la partida y copias antiguas en la nube.',
 'Pausa sincronizada, objetivo y nota de la sala.',
 'Controles táctiles que se mueven y se ajustan uno a uno.',
 'Ayuda en español simple y botón para enviar un problema a Muse.',
];
export function trafficLight(ms, connected=true){
 if(!connected||ms==null||!Number.isFinite(ms)) return {color:'rojo',label:'Mal o sin conexión',ms:null};
 if(ms<=120) return {color:'verde',label:'Bien',ms:Math.round(ms)};
 if(ms<=280) return {color:'amarillo',label:'Regular, puede dar tirones',ms:Math.round(ms)};
 return {color:'rojo',label:'Mal',ms:Math.round(ms)};
}
export function connectionTest(samples=[]){
 const ok=samples.filter(x=>Number.isFinite(x));
 if(!ok.length) return {level:'mala',label:'Mala: no responde',ms:null};
 const ms=Math.round(ok.reduce((a,b)=>a+b,0)/ok.length);
 const t=trafficLight(ms,true);
 return {level:t.color==='verde'?'buena':t.color==='amarillo'?'regular':'mala',label:`${t.color==='verde'?'Buena':t.color==='amarillo'?'Regular':'Mala'} (${ms} ms)`,ms};
}
export function achievementsFor(totalSeconds=0,sessions=0){
 const h=totalSeconds/3600; const out=[];
 if(sessions>=1||totalSeconds>0) out.push('Primera sesión juntos');
 if(h>=1) out.push('1 hora juntos'); if(h>=5) out.push('5 horas juntos');
 if(h>=10) out.push('10 horas juntos'); if(h>=25) out.push('25 horas juntos');
 return out;
}
const REGIONS={E:'Inglés (EE. UU./internacional)',S:'Español',P:'Europa (varios idiomas)',J:'Japonés',D:'Alemán',F:'Francés',I:'Italiano',U:'Australiano'};
export function regionLanguage(gameCode=''){
 const c=String(gameCode||'').toUpperCase(); if(c.length<4) return 'Región/idioma no detectados';
 return REGIONS[c[3]]||`Código de región ${c[3]}`;
}
export function saveFitsGame(bytes, expectedSize=null){
 const n=bytes?.length||0;
 if(!n) return {ok:false,reason:'El archivo está vacío.'};
 if(n>1024*1024) return {ok:false,reason:'Es demasiado grande para una partida GBA.'};
 if(expectedSize&&n!==expectedSize) return {ok:false,reason:`No encaja: tu partida actual ocupa ${expectedSize} bytes y esta ${n}.`};
 if(![512,8192,32768,65536,131072].includes(n)&&expectedSize==null) return {ok:false,reason:`Tamaño raro (${n} bytes): no parece una partida GBA normal.`};
 return {ok:true,reason:'Encaja con el tamaño esperado.'};
}
export function shouldBackup(lastAt,minutes,now=Date.now()){
 if(![5,10].includes(Number(minutes))) return false;
 return !lastAt||now-lastAt>=Number(minutes)*60000;
}
export function formatBytes(n=0){
  const bytes=Math.max(0,Math.round(Number(n)||0));
  if(bytes<1024)return `${bytes} B`;
  if(bytes<1048576)return `${Math.round(bytes/102.4)/10} KB`.replace('.0 ',' ');
  if(bytes<1073741824)return `${Math.round(bytes/104857.6)/10} MB`.replace('.0 ',' ');
  return `${Math.round(bytes/107374182.4)/10} GB`.replace('.0 ',' ');
}
// Espacio real de la app: navigator.storage.estimate() en el WebView
// de Yuri devolvía 0 B de 10240.00 MB (falso). Se suma lo guardado de
// verdad (IndexedDB + localStorage) y no se enseña ninguna cuota.
export function storageUsedText(bytes){
  const used=Math.max(0,Math.round(Number(bytes)||0));
  if(!used) return 'Espacio usado por la app en este móvil: todavía casi nada (sin juegos ni partidas guardadas aquí).';
  return `Espacio usado por la app en este móvil: ${formatBytes(used)} (tus juegos, partidas y ajustes guardados aquí).`;
}
export function valueSizeBytes(value){
  if(value==null) return 0;
  if(typeof value==='string') return new Blob([value]).size;
  if(value instanceof Blob) return value.size;
  if(value instanceof ArrayBuffer) return value.byteLength;
  if(ArrayBuffer.isView(value)) return value.byteLength;
  if(Array.isArray(value)) return value.reduce((sum,item)=>sum+valueSizeBytes(item),0);
  if(typeof value==='object'){
    let sum=0;
    for(const [key,item] of Object.entries(value)) sum+=new Blob([key]).size+valueSizeBytes(item);
    return sum;
  }
  return 8;
}
export function presenceLabel(activity,online){
 if(!online) return 'No está'; if(activity==='playing')return 'Jugando'; if(activity==='ready')return 'Listo'; return 'En el menú/sala';
}
export function warningKind({online=true,serverOk=true,partnerOnline=true}={}){
 if(!online) return 'Tu internet parece cortado.';
 if(!serverOk) return 'El servidor no responde ahora mismo.';
 if(!partnerOnline) return 'Tu compañero no está conectado; esperamos sin cerrar el juego.';
 return '';
}
export function sanitizeRoomText(v,max=160){return String(v||'').trim().slice(0,max);}
export function estimateDataMB(bytes){return Math.round((bytes/1048576)*100)/100;}
