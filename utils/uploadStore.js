const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UploadedFile = require('../models/uploadedFile');

const uploadsDir = path.join(__dirname, '..', 'uploads');

const sanitizeFilename = (name) =>
    String(name || 'image')
        .replace(/[^a-zA-Z0-9._-]/g, '-')
        .replace(/-+/g, '-')
        .slice(-80);

const buildFilename = (originalname) =>
    `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${sanitizeFilename(originalname)}`;

// Vercel's filesystem is read-only and serverless instances do not keep local
// files, so uploaded images are stored in MongoDB instead.
const saveUploadToDatabase = async (file) => {
    if (!file || !file.buffer) return null;

    const filename = buildFilename(file.originalname);

    await UploadedFile.create({
        filename,
        mimetype: file.mimetype || 'application/octet-stream',
        size: file.size || file.buffer.length,
        data: file.buffer
    });

    return filename;
};

const deleteFromDatabase = async (filename) => {
    if (!filename) return;

    try {
        await UploadedFile.deleteOne({ filename });
    } catch (error) {
        console.error('Upload database cleanup error:', error.message);
    }
};

const deleteFromDisk = (filename) => {
    if (!filename) return;

    fs.unlink(path.join(uploadsDir, filename), (error) => {
        if (error && error.code !== 'ENOENT') {
            console.error('Upload disk cleanup error:', error.message);
        }
    });
};

// Removes an image referenced as `/uploads/<filename>` from both MongoDB
// (Vercel) and local disk (development / Railway).
const removeImagePath = async (imagePath) => {
    if (!imagePath || typeof imagePath !== 'string' || !imagePath.startsWith('/uploads/')) return;

    const filename = path.basename(imagePath);
    if (!filename || filename === '.' || filename === '..') return;

    await deleteFromDatabase(filename);
    deleteFromDisk(filename);
};

// Cleans up a file that was uploaded for a request that ended up failing.
const removeUploadedFile = async (file) => {
    if (!file) return;

    if (file.filename) await deleteFromDatabase(file.filename);

    if (file.path) {
        fs.unlink(file.path, (error) => {
            if (error && error.code !== 'ENOENT') {
                console.error('Failed upload cleanup error:', error.message);
            }
        });
    } else if (file.filename) {
        deleteFromDisk(file.filename);
    }
};

module.exports = {
    saveUploadToDatabase,
    removeImagePath,
    removeUploadedFile,
    deleteFromDatabase,
    deleteFromDisk
};
