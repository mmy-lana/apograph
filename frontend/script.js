// Toggles the install command block in the hero.
(function () {
  'use strict';

  var installBtn = document.getElementById('install-btn');
  var installCmd = document.getElementById('install-cmd');
  if (installBtn && installCmd) {
    installBtn.addEventListener('click', function () {
      var hidden = installCmd.classList.toggle('hidden');
      installCmd.setAttribute('aria-hidden', hidden ? 'true' : 'false');
      installBtn.setAttribute('aria-expanded', hidden ? 'false' : 'true');
    });
  }
})();
