const mongoose = require('mongoose');

let connectionPromise = null;

// Serverless hosts (Vercel) invoke the app many times in the same instance,
// so the connection is cached and reused instead of reconnecting per request.
const connectDB = async () => {
    if (mongoose.connection.readyState === 1) {
        return mongoose.connection;
    }

    if (!connectionPromise) {
        connectionPromise = mongoose
            .connect(process.env.DB_URI, {
                serverSelectionTimeoutMS: 15000,
                maxPoolSize: 10
            })
            .then((instance) => {
                console.log('MongoDB Connected Successfully');
                return instance.connection;
            })
            .catch((error) => {
                console.log('MongoDB Connection Failed:', error.message);
                throw error;
            })
            .finally(() => {
                // Allow a retry on the next request if this attempt failed.
                connectionPromise = null;
            });
    }

    return connectionPromise;
};

module.exports = connectDB;
