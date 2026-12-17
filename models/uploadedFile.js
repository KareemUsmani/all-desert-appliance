const mongoose = require('mongoose');

const uploadedFileSchema = new mongoose.Schema(
    {
        filename: {
            type: String,
            required: true,
            unique: true,
            index: true
        },
        mimetype: {
            type: String,
            default: 'application/octet-stream'
        },
        size: {
            type: Number,
            default: 0
        },
        data: {
            type: Buffer,
            required: true
        }
    },
    {
        timestamps: true,
        collection: 'uploads'
    }
);

module.exports = mongoose.model('UploadedFile', uploadedFileSchema);
