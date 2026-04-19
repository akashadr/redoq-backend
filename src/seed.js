const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');
require('dotenv').config();

const prisma = new PrismaClient();

async function main() {
  const hash = await bcrypt.hash('password123', 10);

  const users = [
    { name: 'Alice Creator', email: 'creator@redoq.com', password: hash, role: 'CREATOR' },
    { name: 'Bob Reviewer L1', email: 'reviewer1@redoq.com', password: hash, role: 'REVIEWER_1' },
    { name: 'Carol Reviewer L2', email: 'reviewer2@redoq.com', password: hash, role: 'REVIEWER_2' },
    { name: 'Dave Admin', email: 'admin@redoq.com', password: hash, role: 'ADMIN' },
  ];

  for (const user of users) {
    await prisma.user.upsert({
      where: { email: user.email },
      update: {},
      create: user,
    });
  }

  console.log('Seed complete. Demo accounts (all password: password123):');
  users.forEach(u => console.log(`  ${u.role.padEnd(12)} ${u.email}`));
}

main()
  .catch(e => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
