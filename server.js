require('dotenv').config();

const cors = require('cors');
const express = require('express');
const cookieParser = require('cookie-parser');
const mongoose = require('mongoose');
const path = require('path');

const connectDB = require('./config/db');
const routes = require('./routes');
const UploadedFile = require('./models/uploadedFile');

const PORT = process.env.PORT || 8080;

const app = express();

const normalizedOrigin = (origin = '') => origin.trim().replace(/\/+$/, '');

// Origins explicitly allowed through env (comma separated).
// Example: CORS_ORIGINS=https://your-frontend.vercel.app,https://your-domain.com
const configuredOrigins = (
    process.env.CORS_ORIGINS || process.env.FRONTEND_URL || process.env.CLIENT_URL || ''
)
    .split(',')
    .map(normalizedOrigin)
    .filter(Boolean);

const localOrigins = [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:4173',
    'http://127.0.0.1:4173'
];

const allowedOrigins = new Set([...localOrigins, ...configuredOrigins]);

if (process.env.RAILWAY_PUBLIC_DOMAIN) {
    allowedOrigins.add(
        normalizedOrigin(`https://${process.env.RAILWAY_PUBLIC_DOMAIN.replace(/^https?:\/\//i, '')}`)
    );
}

// If no frontend origin is configured on the host, allow hosted frontends
// (auth uses Bearer tokens, not cookies, so this is safe). Set CORS_ORIGINS
// on the host to restrict access to specific domains.
const restrictOrigins = configuredOrigins.length > 0;

app.use(cors({
    origin(origin, callback) {
        // Allow health checks and server-to-server requests without an Origin header
        if (!origin) {
            return callback(null, true);
        }

        const normalized = normalizedOrigin(origin);

        if (!restrictOrigins || allowedOrigins.has(normalized)) {
            return callback(null, true);
        }

        return callback(new Error(`Origin ${normalized} is not allowed by CORS`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Health Check API
app.get('/health', async (req, res) => {
    const dbStates = ['disconnected', 'connected', 'connecting', 'disconnecting'];
    let database = dbStates[mongoose.connection.readyState] || 'unknown';

    // Serverless instances start without a connection, so connect on demand
    // to report an accurate status.
    if (mongoose.connection.readyState !== 1) {
        try {
            await connectDB();
            database = 'connected';
        } catch (error) {
            database = 'disconnected';
        }
    }

    res.status(200).json({
        success: true,
        message: 'Server is healthy',
        status: 'OK',
        database,
        timestamp: new Date()
    });
});

// Connect lazily so serverless cold starts (Vercel) work without a long-lived
// listener. The connection promise is cached inside config/db.js.
const ensureDatabase = async (req, res, next) => {
    try {
        await connectDB();
        return next();
    } catch (error) {
        console.error('Database unavailable:', error.message);

        return res.status(503).json({
            success: false,
            message: 'Database is temporarily unavailable. Please try again.'
        });
    }
};

// Uploaded images stored in MongoDB (Vercel / UPLOAD_STORAGE=db).
app.get('/uploads/:filename', ensureDatabase, async (req, res, next) => {
    try {
        const file = await UploadedFile.findOne({ filename: req.params.filename }).lean();

        if (!file || !file.data) {
            return next();
        }

        res.set('Content-Type', file.mimetype || 'application/octet-stream');
        res.set('Cache-Control', 'public, max-age=31536000, immutable');

        return res.send(
            Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data.buffer || file.data)
        );
    } catch (error) {
        return next(error);
    }
});

// Uploaded product images kept on disk (local development / Railway).
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Routes
app.use('/api', ensureDatabase, routes);

// Error handler (including blocked CORS origins)
app.use((err, req, res, next) => {
    if (err?.message?.includes('not allowed by CORS')) {
        return res.status(403).json({
            success: false,
            message: 'This origin is not allowed to access the API'
        });
    }

    console.error('Unhandled server error:', err);

    if (res.headersSent) {
        return next(err);
    }

    return res.status(500).json({
        success: false,
        message: 'Internal server error'
    });
});

// Server
const startServer = async () => {
    try {
        await connectDB();
    } catch (error) {
        console.error('Unable to start the server without a database connection.');
        process.exit(1);
    }

    app.listen(PORT, '0.0.0.0', () => {
        console.log(`Server running on  http://localhost:${PORT}`);
    });
};

// On Vercel the exported app is invoked as a function, so no listener is needed.
if (!process.env.VERCEL) {
    startServer();
}

module.exports = app;
