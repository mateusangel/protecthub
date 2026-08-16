const { execSync } = require('child_process');
const path = require('path');
require('dotenv').config();

console.log('🚀 Aplicando migrations do Prisma...');

try {
  const result = execSync('npx prisma migrate deploy', {
    cwd: __dirname,
    stdio: 'inherit',
    env: process.env,
  });
  console.log('✅ Migrations aplicadas com sucesso!');
} catch (error) {
  console.error('❌ Erro ao aplicar migrations:', error.message);
  process.exit(1);
}
