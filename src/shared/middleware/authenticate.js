const createHttpError = require("http-errors");
const userService = require("../../modules/users/user.service");

// Reads the accessToken cookie: the decoded token, or null when it is missing,
// malformed or expired.
const decodeToken = (accessToken) => {
  if (!accessToken) return null;
  try {
    return userService.verifyAccessToken(accessToken);
  } catch {
    return null;
  }
};

// Loads the user identified by the accessToken cookie into req.user. Only a
// missing, bad or expired token (or a deleted user) is a 401, which sends the
// POS to the login page. A database error while loading the user is passed on
// as a server error, so a brief outage doesn't log the cashier out.
const authenticate = async (req, res, next) => {
  const { accessToken } = req.cookies || {};
  if (!accessToken) {
    return next(createHttpError(401, "Please provide token!"));
  }

  const decodedToken = decodeToken(accessToken);
  if (!decodedToken) {
    return next(createHttpError(401, "Invalid Token!"));
  }

  try {
    const user = await userService.findById(decodedToken._id);
    if (!user) {
      return next(createHttpError(401, "User not exist!"));
    }

    req.user = user;
    return next();
  } catch (error) {
    return next(error);
  }
};

// Like authenticate, but lets a request without a valid token through
// (req.user stays unset): for endpoints that also serve visitors.
const optionalAuthenticate = async (req, res, next) => {
  try {
    const decodedToken = decodeToken((req.cookies || {}).accessToken);
    if (decodedToken) {
      req.user = (await userService.findById(decodedToken._id)) || undefined;
    }
  } catch {
    req.user = undefined;
  }
  next();
};

module.exports = authenticate;
module.exports.optionalAuthenticate = optionalAuthenticate;
