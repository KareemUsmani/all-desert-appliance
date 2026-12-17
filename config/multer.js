const multer = require('multer');
const path = require('path');
const fs = require('fs');

const uploadsDir = path.join(__dirname, '..', 'uploads');

// Vercel's filesystem is read-only, so images are stored in MongoDB there.
// Set UPLOAD_STORAGE=db to use the same behaviour on any other host.
const useDatabaseStorage = Boolean(process.env.VERCEL) || process.env.UPLOAD_STORAGE === 'db';

const storage = useDatabaseStorage
    ? multer.memoryStorage()
    : multer.diskStorage({
        destination: (req, file, cb) => {
            fs.mkdirSync(uploadsDir, { recursive: true });
            cb(null, uploadsDir);
        },

        filename: (req, file, cb) => {
            const uniqueName = Date.now() + '-' + file.originalname;
            cb(null, uniqueName);
        }
    });

// Allow only image files
const fileFilter = (req, file, cb) => {
    const allowedTypes = /jpeg|jpg|png|webp/;
    const ext = path.extname(file.originalname).toLowerCase();
    const mime = allowedTypes.test(file.mimetype);

    if (allowedTypes.test(ext) && mime) {
        cb(null, true);
    } else {
        cb(new Error('Only image files are allowed'));
    }
};

const uploader = multer({
    storage,
    fileFilter,
    // Vercel rejects request bodies larger than 4.5 MB.
    limits: { fileSize: 4 * 1024 * 1024 }
});

const persistUploadedFile = async (file) => {
    if (!file || file.filename) return;

    const { saveUploadToDatabase } = require('../utils/uploadStore');
    file.filename = await saveUploadToDatabase(file);
};

// Keeps the existing `upload.single('image')` route API while transparently
// saving memory-stored files to MongoDB before the controller runs.
const upload = {
    single(fieldName) {
        const middleware = uploader.single(fieldName);

        return (req, res, next) => {
            middleware(req, res, async (error) => {
                if (error) return next(error);

                try {
                    await persistUploadedFile(req.file);
                    return next();
                } catch (persistError) {
                    return next(persistError);
                }
            });
        };
    }
};

module.exports = upload;
