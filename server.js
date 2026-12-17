require('dotenv').config();
const cors = require('cors');


const PORT = process.env.PORT || 8080;


const express = require('express');
const cookieParser = require('cookie-parser');
const path = require('path');
const connectDB = require('./config/db');

const routes = require('./routes');

const app = express();

app.use(cors({
    origin: 'http://localhost:5173',
    credentials: true
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Uploaded product images
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Health Check API
app.get('/health', (req, res) => {
    res.status(200).json({
        success: true,
        message: 'Server is healthy    ',
        status: 'OK',
        timestamp: new Date()
    });
});

// Database
connectDB();

// Routes
app.use('/api', routes);

// Server
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on  http://localhost:${PORT}`);
});
