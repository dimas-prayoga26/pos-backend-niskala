const config = require("../../config/env");
const asyncHandler = require("../../shared/http/asyncHandler");
const userService = require("./user.service");

// Lax: the POS and its API are one site (pos. / api-pos.coffeeniskala.com,
// demo. / api-kemang.kopiniskala.com), so the cookie goes with the POS's own
// requests and never with another website's.
const authCookieOptions = {
  maxAge: userService.SESSION_MAX_AGE_MS,
  httpOnly: true,
  sameSite: "lax",
  secure: config.nodeEnv === "production",
};

// req.user: the logged-in requester, if any (see optionalAuthenticate).
const register = asyncHandler(async (req, res) => {
  const newUser = await userService.register(req.body, req.user);

  res.status(201).json({ success: true, message: "New user created!", data: newUser });
});

const updateUser = asyncHandler(async (req, res) => {
  const user = await userService.update(req.params.id, req.body || {});

  res.status(200).json({ success: true, message: "Akun berhasil diubah.", data: user });
});

const deleteUser = asyncHandler(async (req, res) => {
  await userService.remove(req.params.id, req.user);

  res.status(200).json({ success: true, message: "Akun berhasil dihapus." });
});

const login = asyncHandler(async (req, res) => {
  const { accessToken, user } = await userService.login(req.body);

  res.cookie("accessToken", accessToken, authCookieOptions);
  res.status(200).json({ success: true, message: "User login successfully!", data: user });
});

// req.user is loaded fresh from the database by the authenticate middleware.
// The POS asks for it on every load, so the login is renewed here: a device in
// use never reaches the end of its 30 days.
const getUserData = asyncHandler(async (req, res) => {
  res.cookie("accessToken", userService.signAccessToken(req.user._id), authCookieOptions);
  res.status(200).json({ success: true, data: req.user });
});

const getUsers = asyncHandler(async (req, res) => {
  const users = await userService.findAll();

  res.status(200).json({ success: true, data: users });
});

const logout = asyncHandler(async (req, res) => {
  res.clearCookie("accessToken", authCookieOptions);
  res.status(200).json({ success: true, message: "User logout successfully!" });
});

module.exports = { deleteUser, getUserData, getUsers, login, logout, register, updateUser };
