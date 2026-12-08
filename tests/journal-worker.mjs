import { Journal } from '../src/journal.mjs';
const journal = new Journal(process.argv[2]);
const result = journal.reserve(JSON.parse(process.argv[3]));
process.stdout.write(JSON.stringify(result));
journal.close();
