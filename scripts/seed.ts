import { seedDatabase } from '../server/seedData.ts';

const reset = process.argv.includes('--reset');

seedDatabase({ reset })
  .then(() => {
    console.log(reset ? 'Database and encrypted file storage reset and seeded.' : 'Database seeded (if empty).');
    process.exit(0);
  })
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  });
