import test from 'node:test'; import assert from 'node:assert/strict';
import {trafficLight,connectionTest,achievementsFor,regionLanguage,saveFitsGame,shouldBackup} from '../public/features114.mjs';
import {canAdvance} from '../public/logic.mjs';
import {sanitizeSettings} from '../public/settings.mjs';
test('semáforo y prueba conexión',()=>{assert.equal(trafficLight(50).color,'verde');assert.equal(trafficLight(200).color,'amarillo');assert.equal(trafficLight(900).color,'rojo');assert.equal(connectionTest([40,60]).level,'buena');});
test('logros, región, partida encaja, copias',()=>{assert.ok(achievementsFor(5*3600,3).includes('5 horas juntos'));assert.match(regionLanguage('BPES'),/Español/);assert.equal(saveFitsGame(new Uint8Array(32768),32768).ok,true);assert.equal(saveFitsGame(new Uint8Array(10),32768).ok,false);assert.equal(shouldBackup(0,5,400000),true);});
test('sala de 4 es máximo no mínimo: con 3 (o 1) se puede jugar',()=>{const now=Date.now();const room={together:true,maxPlayers:4,members:[1,2,3].map(id=>({id,lastSeen:now}))};assert.equal(canAdvance(room,1,now),true);room.members.push({id:4,lastSeen:now});assert.equal(canAdvance(room,1,now),true);});
test('ajustes 1.1.4 saneados',()=>{const s=sanitizeSettings({backupMinutes:7,playerColor:'rojo',largeText:true});assert.equal(s.backupMinutes,5);assert.equal(s.playerColor,'#a62639');assert.equal(s.largeText,true);});
