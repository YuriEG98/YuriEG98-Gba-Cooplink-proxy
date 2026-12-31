// Beta clásica: interfaz antigua simple tipo emulador clásico.
// Solo se incluye en la APK beta (build.sh GBA_BETA=1 la enlaza en
// index.html); la estable no carga este archivo. Reutiliza las mismas
// pantallas y funciones de app.js, pero bien visible desde que se
// abre: menú principal en lista siempre visible (sin barra inferior),
// al entrar abre directamente «Cargar juego» con ruta y lista de
// archivos, y dentro del juego una ventanita de menú como las de antes.
(function () {
  'use strict';
  document.body.classList.add('classic');
  document.title = 'GBA CoopLink Beta';

  function go(view) {
    var button = document.querySelector('#bottomNav [data-view="' + view + '"]');
    if (button) button.click();
  }
  function openTools(sectionText) {
    go('jugar');
    var panel = document.getElementById('toolsPanel');
    var tools = document.getElementById('toolsButton');
    if (panel && panel.hidden && tools) tools.click();
    if (sectionText && panel) {
      var sections = panel.querySelectorAll('.tool-section h3');
      for (var i = 0; i < sections.length; i++) {
        if (sections[i].textContent.trim() === sectionText) {
          sections[i].scrollIntoView({ behavior: 'smooth', block: 'start' });
          break;
        }
      }
    }
  }

  // --- barra superior clásica con menú en lista -------------------------
  var bar = document.createElement('div');
  bar.className = 'classic-bar';
  bar.innerHTML = '<div><strong>GBA CoopLink Beta</strong>'
    + '<small>Estilo clásico · para probar</small></div>';
  var shell = document.querySelector('.shell');
  if (shell) shell.insertBefore(bar, shell.firstChild);

  // --- menú principal en lista, siempre visible (sin barra inferior) ---
  var nav = document.createElement('nav');
  nav.className = 'classic-main-menu';
  nav.setAttribute('aria-label', 'Menú clásico');
  var items = [
    ['Continuar', 'jugar', function () { go('jugar'); }],
    ['Cargar juego', 'biblioteca', function () { go('biblioteca'); }],
    ['Salas', 'salas', function () { go('salas'); }],
    ['Estados guardados', 'estados', function () { openTools('Estados guardados'); }],
    ['Ajustes', 'config', function () { go('config'); }],
  ];
  var navButtons = {};
  items.forEach(function (item) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'classic-main-item';
    b.innerHTML = '<span>' + item[0] + '</span><span class="classic-chevron">›</span>';
    b.addEventListener('click', function () {
      markActive(item[1]);
      item[2]();
    });
    navButtons[item[1]] = b;
    nav.appendChild(b);
  });
  function markActive(view) {
    Object.keys(navButtons).forEach(function (key) {
      navButtons[key].classList.toggle('active', key === view);
    });
  }
  if (shell) shell.insertBefore(nav, bar.nextSibling);
  markActive('biblioteca');

  // El menú en lista solo tiene sentido con la sesión iniciada; en la
  // pantalla de acceso se oculta (la barra clásica se queda).
  var appView = document.getElementById('appView');
  function syncNavVisibility() {
    nav.hidden = !appView || appView.hidden;
  }
  syncNavVisibility();

  // Al entrar (sesión guardada o tras iniciar sesión) la beta abre
  // directamente en «Cargar juego», como los emuladores antiguos, en
  // vez de en la consola de la estable. Solo la primera vez.
  var openedClassicHome = false;
  function openClassicHomeOnce() {
    if (openedClassicHome || !appView || appView.hidden) return;
    openedClassicHome = true;
    markActive('biblioteca');
    go('biblioteca');
  }
  if (appView && window.MutationObserver) {
    new MutationObserver(function () {
      syncNavVisibility();
      openClassicHomeOnce();
    }).observe(appView, { attributes: true, attributeFilter: ['hidden'] });
  }
  var tries = 0;
  var timer = setInterval(function () {
    syncNavVisibility();
    openClassicHomeOnce();
    if (openedClassicHome || ++tries > 40) clearInterval(timer);
  }, 250);

  // --- ventanita de menú dentro del juego -------------------------------
  var wrap = document.createElement('div');
  wrap.className = 'classic-game-menu-wrap';
  wrap.hidden = true;
  var gameMenu = document.createElement('div');
  gameMenu.className = 'classic-game-menu';
  var gameItems = [
    ['Cambiar de juego', function () { markActive('biblioteca'); go('biblioteca'); }],
    ['Cargar', function () { openTools('Estados guardados'); }],
    ['Guardar', function () { openTools('Estados guardados'); }],
    ['Avance rápido', function () {
      var speed = document.getElementById('speedButton');
      if (speed) speed.click();
    }],
    ['Trucos', function () { openTools('Trucos'); }],
    ['Ajustes', function () { markActive('config'); go('config'); }],
  ];
  gameItems.forEach(function (item) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = item[0];
    b.addEventListener('click', function () {
      wrap.hidden = true;
      item[1]();
    });
    gameMenu.appendChild(b);
  });
  wrap.appendChild(gameMenu);
  wrap.addEventListener('click', function (event) {
    if (event.target === wrap) wrap.hidden = true;
  });
  document.body.appendChild(wrap);

  var toolbar = document.querySelector('.toolbar');
  if (toolbar) {
    var openButton = document.createElement('button');
    openButton.type = 'button';
    openButton.className = 'primary classic-open-menu';
    openButton.textContent = 'Menú';
    openButton.addEventListener('click', function () { wrap.hidden = false; });
    toolbar.insertBefore(openButton, toolbar.firstChild);
  }

  // --- biblioteca como «Cargar juego» con ruta --------------------------
  var libraryTitle = document.querySelector('#libraryView h2');
  if (libraryTitle) {
    libraryTitle.textContent = 'Cargar juego';
    var path = document.createElement('div');
    path.className = 'classic-path';
    path.innerHTML = '<span class="classic-back">←</span> /storage/emulated/0/GBA';
    libraryTitle.parentNode.insertBefore(path, libraryTitle.nextSibling);
    var folders = document.createElement('div');
    folders.className = 'classic-folders';
    [['..', 'Carpeta superior'], ['Saves/', 'Carpeta'], ['Cheats/', 'Carpeta']]
      .forEach(function (folder) {
        var row = document.createElement('div');
        row.className = 'classic-folder-row';
        row.innerHTML = '<span class="classic-folder-icon"></span><span><strong>'
          + folder[0] + '</strong><small>' + folder[1] + '</small></span>';
        folders.appendChild(row);
      });
    path.parentNode.insertBefore(folders, path.nextSibling);
  }

  // --- ajustes en lista por apartados clásicos --------------------------
  var renames = {
    'Pantalla y consola': 'Vídeo',
    'Sonido': 'Audio',
    'Controles virtuales': 'Controles',
    'Mando físico': 'Controles · mando',
    'Aspecto': 'Otros · aspecto',
    'Juego': 'Otros · juego',
    'Avisos': 'Otros · avisos',
    'Tu cuenta': 'Otros · tu cuenta',
    'Servidor y versión': 'Otros · servidor y versión',
  };
  document.querySelectorAll('#settingsView h3').forEach(function (h) {
    var text = h.textContent.trim();
    if (renames[text]) h.textContent = renames[text];
  });
  var settingsTitle = document.querySelector('#settingsView h2');
  if (settingsTitle) settingsTitle.textContent = 'Ajustes';
})();
