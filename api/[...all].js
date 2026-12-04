const handler = require('./index');

module.exports = (req, res) => {
  if (req.url && !req.url.startsWith('/api')) {
    const all = req.query?.all;
    const segments = Array.isArray(all)
      ? all.join('/')
      : typeof all === 'string'
      ? all
      : '';
    const qIdx = req.url.indexOf('?');
    const search = qIdx >= 0 ? req.url.slice(qIdx) : '';
    req.url = (segments ? `/api/${segments}` : '/api') + search;
  }
  return handler(req, res);
};
