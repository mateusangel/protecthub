import { execSync } from 'child_process';
import { config } from 'dotenv';

config();

console.log('🚀 Aplicando migrations do Prisma...');

try {
  const result = execSync('npx prisma migrate deploy', {
    stdio: 'inherit',
    env: process.env,
  });
  console.log('✅ Migrations aplicadas com sucesso!');
  process.exit(0);
} catch (error) {
  console.error('❌ Erro ao aplicar migrations:', error.message);
  process.exit(1);
}
