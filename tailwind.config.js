// Builds styles.css from the classes used in the pages and in index.html's JS templates.
// Rebuild after changing classes:  npm run build:css
module.exports = {
  content: ['./index.html', './delete-account.html', './contact.html', './terms.html', './refund.html', './privacy.html'],
  theme: { extend: {} },
  plugins: [],
};
