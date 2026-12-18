const bcrypt = require("bcryptjs");
const { MONGO_URI } = require("../src/config/env");
const { connectDB, disconnectDB } = require("../src/config/db");
const User = require("../src/models/User");
const { validateEmail } = require("../src/utils/validation");

async function seedAdmin() {
  const name = (process.env.ADMIN_NAME || "Library Admin").trim();
  const email = (process.env.ADMIN_EMAIL || "admin@libshare.local").trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;

  if (!validateEmail(email)) {
    throw new Error(`Invalid ADMIN_EMAIL: ${email}`);
  }
  if (!password || password.length < 8) {
    throw new Error("ADMIN_PASSWORD must be set in environment and be at least 8 characters long.");
  }

  await connectDB(MONGO_URI, { seed: false });

  const existing = await User.findOne({ email });
  if (existing) {
    if (existing.role !== "admin") {
      existing.role = "admin";
      await existing.save();
      console.log(`Promoted existing user '${email}' to admin.`);
    } else {
      console.log(`Admin user '${email}' already exists.`);
    }
  } else {
    const hashedPassword = await bcrypt.hash(password, 10);
    await User.create({
      name,
      email,
      password: hashedPassword,
      role: "admin"
    });
    console.log(`Created admin user '${email}'.`);
  }

  await disconnectDB();
}

seedAdmin().catch(async (err) => {
  console.error("Admin seed failed:", err.message);
  await disconnectDB();
  process.exit(1);
});
