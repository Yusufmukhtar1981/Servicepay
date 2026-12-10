const startupReadiness = require("../services/startupReadiness.service");
const mongoose = require("mongoose");

const connectDB = async () => {
  const mongoUri = process.env.MONGODB_URI;
  if (typeof mongoUri !== "string" || !mongoUri.trim()) {
    throw new Error("Required MongoDB environment variable is missing: MONGODB_URI");
  }

  try {
    const connection = await mongoose.connect(mongoUri, {
      maxPoolSize: Number(process.env.MONGO_MAX_POOL_SIZE || 30),
      minPoolSize: Number(process.env.MONGO_MIN_POOL_SIZE || 5),
      maxIdleTimeMS: 60000,
      serverSelectionTimeoutMS: 10000,
      socketTimeoutMS: 45000,
    });

    await startupReadiness.verify(connection.connection);

    console.log(
      `MongoDB connected: ${connection.connection.host}`
    );
  } catch (error) {
    const connectionError = new Error(
      `MongoDB connection failed: ${error.message}`
    );
    connectionError.cause = error;
    console.error(connectionError.message);
    throw connectionError;
  }
};

module.exports = connectDB;