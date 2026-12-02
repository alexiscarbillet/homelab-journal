import { createDatabase, createLocalUser, defaultDatabasePath, resetLocalPassword } from "../src/database.js";

const [action, username] = process.argv.slice(2);
const password = process.env.JOURNAL_USER_PASSWORD;

if (!["add", "password"].includes(action) || !username || !password) {
  console.error("Usage: JOURNAL_USER_PASSWORD=<secret> npm run user -- <add|password> <username>");
  process.exitCode = 1;
} else {
  const database = createDatabase(defaultDatabasePath());
  try {
    if (action === "add") {
      const user = await createLocalUser(database, username, password);
      console.log(`Created journal user "${user.username}".`);
    } else {
      await resetLocalPassword(database, username, password);
      console.log(`Updated password and revoked sessions for "${username}".`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    database.close();
  }
}
