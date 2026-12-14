import config from '@/config';
import RequestError from '@/errors/request.errors';
import { Logger } from '@/logger';
import { reduce } from '@/reducers';
import { BYTES_PER_MB } from '@/util';
import FileAPI from '@api/file';
import { UserAPI } from '@api/user';
import { AccessType } from '@generated/graphql';
import {
  setUser,
  verifyAuthenticated,
  verifyFileReadAccess,
  verifyFilesAdmin,
} from '@middleware/rest/auth';
import { fileReduce } from '@reducer/file';
import { Router, static as staticFiles } from 'express';
import upload, { UploadedFile } from 'express-fileupload';
import { extname } from 'path';

const filesRoute = Router();

const fileApi = new FileAPI();
const userApi = new UserAPI();
const logger = Logger.getLogger('FileRoutes');

const isAvatarImage = (file: UploadedFile): boolean => {
  const extension = extname(file.name).toLowerCase();
  const data = file.data;

  switch (extension) {
    case '.jpg':
    case '.jpeg':
      return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    case '.png':
      return (
        data.length >= 8 &&
        data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      );
    case '.gif':
      return (
        data
          .subarray(0, 6)
          .toString('ascii')
          .match(/^GIF8[79]a$/) !== null
      );
    case '.webp':
      return (
        data.length >= 12 &&
        data.subarray(0, 4).toString('ascii') === 'RIFF' &&
        data.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    default:
      return false;
  }
};

export interface UploadFileRequest {
  body: {
    path?: string;
    accessType?: AccessType;
  };
  files: {
    file?: UploadedFile[];
  };
}

// Sets res.locals.getUser as a helper function for getting the current user
filesRoute.use(setUser);

/**
 * HTTP POST endpoint for handling uploading of files
 * Requests are to be sent using FormData with a parameter of `file`
 * containing the file to upload
 *
 * Type and path parameters can be supplied in FormData body
 *
 * @default `type`: AccessType.Public
 * @default `path`: '/'
 *
 * Uploads are restricted to users with the FilesAdmin permission (or Superadmin).
 */

filesRoute.post('/upload', verifyAuthenticated, verifyFilesAdmin, upload(), async (req, res) => {
  const { body, files } = req as UploadFileRequest;

  if (!files?.file) {
    // If no file is provided, send HTTP status 400
    return res.status(400).send('File missing');
  }

  const file = files.file instanceof Array ? files.file[0] : files.file;

  // Check file size (file.size is in bytes)
  const maxSize = config.FILES.MAX_FILE_UPLOAD_SIZE_BYTES;
  if (file.size > maxSize) {
    return res.status(413).send(`File too big, max is ${maxSize / BYTES_PER_MB} MB`);
  }

  const accessType = body?.accessType ?? AccessType.Public;
  const path = body?.path ?? '/';

  if (!Object.values(AccessType).includes(accessType)) {
    return res.status(400).send('Invalid access type');
  }

  try {
    const dbFile = await fileApi.saveFile(file, accessType, path, res.locals.user.username);
    return res.send(reduce(dbFile, fileReduce));
  } catch (e) {
    logger.error(e);
    return res.status(500).send(e);
  }
});

filesRoute.post('/upload/avatar', upload(), verifyAuthenticated, async (req, res) => {
  const { files } = req as UploadFileRequest;

  if (!files?.file) {
    // If no file is provided, send HTTP status 400
    return res.status(400).send('File missing');
  }

  const file = files.file instanceof Array ? files.file[0] : files.file;

  const allowedAvatarExtensions = new Set(['.gif', '.jpg', '.jpeg', '.png', '.webp']);
  if (!allowedAvatarExtensions.has(extname(file.name).toLowerCase()) || !isAvatarImage(file)) {
    return res.status(400).send('Avatar must be an image file');
  }

  // Check if file is too big (file.size is in bytes)
  const maxAvatarSize = config.FILES.MAX_AVATAR_SIZE_BYTES;
  const maxSize = config.FILES.MAX_FILE_UPLOAD_SIZE_BYTES;
  const sizeConstraint = Math.min(maxAvatarSize, maxSize);
  if (file.size > sizeConstraint) {
    return res.status(413).send(`Avatar too big, max is ${sizeConstraint / BYTES_PER_MB} MB`);
  }

  const { user } = res.locals;

  const { username, photoUrl } = user;

  // If user has an existing avatar, delete it
  if (photoUrl) {
    const existingFileId = photoUrl.split('/').pop() ?? ''; // Get the last part of the url (the file id)

    // remove the file
    try {
      await fileApi.deleteFile(existingFileId);
      logger.info(`Deleted existing avatar for user ${username}, fileId: ${existingFileId}`);
    } catch {
      logger.error(
        `Failed to remove existing avatar for user ${username}, fileId: ${existingFileId}`,
      );
    }
  }

  const path = 'avatars';

  const accessType = AccessType.Public;

  const dbFile = await fileApi.saveFile(file, accessType, path, username);

  try {
    await userApi.updateUser(username, { photoUrl: dbFile.folderLocation });
    return res.send(reduce(dbFile, fileReduce));
  } catch (e) {
    const error = e as RequestError;
    return res.status(error.code).send(error.message);
  }
});

// Host static files with a restrictive policy: uploaded HTML/SVG must not execute in the API origin.
filesRoute.use(
  '/',
  (req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  },
  verifyFileReadAccess,
  staticFiles(config.FILES.ROOT),
);

export default filesRoute;
