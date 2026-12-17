require('dotenv').config();
const cors = require('cors');


const PORT = process.env.PORT || 8080;


const express = require('express');
const cookieParser = require('cookie-parser');
const mongoose = require('mongoose');
const path = require('path');
const connectDB = require('./config/db');

const routes = require('./routes');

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

// Uploaded product images
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Health Check API
app.get('/health', (req, res) => {
    const dbStates = ['disconnected', 'connected', 'connecting', 'disconnecting'];
    res.status(200).json({
        success: true,
        message: 'Server is healthy',
        status: 'OK',
        database: dbStates[mongoose.connection.readyState] || 'unknown',
        timestamp: new Date()
    });
});

// Routes
app.use('/api', routes);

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
    await connectDB();

    app.listen(PORT, '0.0.0.0', () => {
        console.log(`Server running on  http://localhost:${PORT}`);
    });
};

startServer();
