import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  console.log('🌱 Seed: garantindo conta master com empresa padrão.');

  const masterUser = await prisma.user.upsert({
    where: { email: 'mateusangeljr@gmail.com' },
    update: {
      name: 'Mateus Angel (Master)',
      password: 'Mg@37661087',
      alertEmail: 'mateusangeljr@gmail.com',
      role: 'admin',
      status: 'active',
      department: 'Administração',
      lastLogin: new Date(),
    },
    create: {
      id: 'u-master-1',
      name: 'Mateus Angel (Master)',
      email: 'mateusangeljr@gmail.com',
      password: 'Mg@37661087',
      alertEmail: 'mateusangeljr@gmail.com',
      role: 'admin',
      status: 'active',
      department: 'Administração',
      createdAt: new Date(),
      lastLogin: new Date(),
    },
  });

  // Cria empresa padrão para master admin
  const masterCompany = await prisma.company.upsert({
    where: { name: 'Empresa Master' },
    update: { status: 'active' },
    create: {
      name: 'Empresa Master',
      displayName: 'Empresa Master (Conta Pagante)',
      status: 'active',
    },
  });

  // Cria businessUnit Matriz padrão
  const masterUnit = await prisma.businessUnit.upsert({
    where: { code: 'MASTER-MATRIZ' },
    update: { companyId: masterCompany.id },
    create: {
      name: 'Matriz',
      code: 'MASTER-MATRIZ',
      type: 'matriz',
      companyId: masterCompany.id,
    },
  });

  // Vincula o master admin à businessUnit
  await prisma.user.update({
    where: { id: masterUser.id },
    data: { businessUnitId: masterUnit.id },
  });

  await prisma.adminAccount.upsert({
    where: { userId: masterUser.id },
    update: {
      canViewCompanies: true,
    },
    create: {
      userId: masterUser.id,
      canViewCompanies: true,
    },
  });

  console.log('✅ Conta master garantida com empresa padrão e AdminAccount.');
}

main()
  .catch((e) => {
    console.error('❌ Erro durante o seed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
