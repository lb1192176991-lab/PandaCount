// Segnaposto finché non c'è il frontend Angular. Rispetta la CSP (niente script inline).
// Il link del gruppo è /g#<token>: il token sta nel fragment, non arriva mai al server.
(function () {
  var stato = document.getElementById('stato');
  if (location.pathname.replace(/\/$/, '') === '/g' && location.hash.length > 1) {
    localStorage.setItem('pandacount.token', location.hash.substring(1));
    history.replaceState(null, '', '/');
  }
  var token = localStorage.getItem('pandacount.token');
  if (!token) return;
  fetch('/api/me', { headers: { Authorization: 'Bearer ' + token } })
    .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
    .then(function (me) { stato.textContent = 'Collegato al gruppo "' + me.group.name + '".'; })
    .catch(function (s) { stato.textContent = 'Link non valido (' + s + ').'; });
})();
