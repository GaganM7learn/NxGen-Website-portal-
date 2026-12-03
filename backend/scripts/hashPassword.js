const bcrypt = require('bcryptjs');

const password = process.argv[2];
if (!password) {
  console.error('Usage: node scripts/hashPassword.js "<your-strong-password>"');
  process.exit(1);
}

const hash = bcrypt.hashSync(password, 12);
console.log('Generated bcrypt hash (copy into ADMIN_PASSWORD_HASH in .env):');
console.log(hash);
