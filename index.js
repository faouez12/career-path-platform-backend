import express from "express";
import { createServer } from "node:http";
import { Server } from "socket.io";

const app = express();
const server = createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
  },
});

const port = Number(process.env.PORT || 3002);

app.get("/", (req, res) => {
  res.send("Welcome to Skill Bridge Socket.io server");
});

const users = {};
const roomLocks = {};
// Single source of truth per room TV: activeTvState[campusId][tvRoomId]
const activeTvState = {};
// Room metadata: roomMeta[code] = { code, name, isPrivate, password, ownerId, permanent }
const roomMeta = {
  "main-campus": {
    code: "main-campus",
    name: "Main Campus",
    isPrivate: false,
    password: null,
    ownerId: null,
    permanent: true,
  },
};
const admins = new Set();

const normalizeCode = (raw) =>
  String(raw || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");

const generateCode = () => {
  const digits = "0123456789";
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += digits.charAt(Math.floor(Math.random() * digits.length));
  }
  return code;
};

io.on("connection", (socket) => {
  let currRoom = null;

  // Create a new room with custom name, short code, and optional password
  socket.on("create-room", (payload, ack) => {
    const name = String(payload?.name || "").trim() || "Study Room";
    const desired = normalizeCode(payload?.code);
    let code = desired || generateCode();
    if (!desired) {
      while (roomMeta[code]) code = generateCode();
    } else if (roomMeta[code]) {
      ack?.({ ok: false, error: "CODE_TAKEN", message: `Room code "${code}" is already in use.` });
      return;
    }

    const isPrivate = Boolean(payload?.isPrivate);
    const password = isPrivate ? String(payload?.password || "").trim() : null;
    if (isPrivate && !password) {
      ack?.({ ok: false, error: "PASSWORD_REQUIRED", message: "Please set a password for a private room." });
      return;
    }

    roomMeta[code] = {
      code,
      name,
      isPrivate,
      password,
      ownerId: socket.id,
      permanent: false,
    };
    if (!users[code]) users[code] = {};
    console.log(socket.id, "created room:", code, isPrivate ? "(private)" : "(public)");
    ack?.({ ok: true, code, name, isPrivate });
  });

  // Check if a room exists before navigating / prompt for password if private
  socket.on("check-room", (payload, ack) => {
    const code = normalizeCode(typeof payload === "string" ? payload : payload?.code);
    const meta = roomMeta[code];
    if (!meta) {
      ack?.({ exists: false, code });
      return;
    }
    const count = users[code] ? Object.keys(users[code]).length : 0;
    ack?.({
      exists: true,
      code: meta.code,
      name: meta.name,
      isPrivate: meta.isPrivate,
      count,
    });
  });

  // List active public rooms for the Room Hub directory
  socket.on("list-public-rooms", (ack) => {
    const list = Object.values(roomMeta)
      .filter((m) => !m.isPrivate)
      .map((m) => ({
        code: m.code,
        name: m.name,
        count: users[m.code] ? Object.keys(users[m.code]).length : 0,
        permanent: Boolean(m.permanent),
      }));
    ack?.(list);
  });

  // Strict join: rejects missing rooms (ROOM_NOT_FOUND) and bad passwords (WRONG_PASSWORD)
  socket.on("join", (payload, ack) => {
    const rawCode = typeof payload === "string" ? payload : payload?.code;
    const password = typeof payload === "object" && payload ? String(payload.password || "").trim() : "";
    const code = normalizeCode(rawCode);

    if (!code || !roomMeta[code]) {
      socket.emit("join-error", { code, error: "ROOM_NOT_FOUND" });
      ack?.({ ok: false, error: "ROOM_NOT_FOUND" });
      return;
    }

    const meta = roomMeta[code];
    if (meta.isPrivate && meta.ownerId !== socket.id && password !== meta.password) {
      socket.emit("join-error", {
        code,
        name: meta.name,
        error: "WRONG_PASSWORD",
      });
      ack?.({ ok: false, error: "WRONG_PASSWORD", name: meta.name });
      return;
    }

    if (currRoom && currRoom !== code) {
      socket.leave(currRoom);
    }
    currRoom = code;
    socket.join(currRoom);
    if (!users[currRoom]) users[currRoom] = {};

    socket.emit("joined-room", {
      code: meta.code,
      name: meta.name,
      isPrivate: meta.isPrivate,
    });
    ack?.({ ok: true, code: meta.code, name: meta.name, isPrivate: meta.isPrivate });

    // Replay current door lock states
    if (roomLocks[currRoom]) {
      for (const [subRoomId, locked] of Object.entries(roomLocks[currRoom])) {
        socket.emit("room-lock", { roomId: subRoomId, locked });
      }
    }

    // Replay active TV states to late joiners
    if (activeTvState[currRoom]) {
      for (const [tvRoomId, state] of Object.entries(activeTvState[currRoom])) {
        if (state.kind === "stream") {
          socket.emit("tv-share", {
            roomId: tvRoomId,
            presenterId: state.presenterId,
            videoTrackId: state.videoTrackId,
            active: true,
          });
        } else if (state.kind === "slide") {
          socket.emit("tv-slide", {
            roomId: tvRoomId,
            presenterId: state.presenterId,
            dataUrl: state.dataUrl,
          });
        }
      }
    }
  });

  socket.on("user-model", (data) => {
    if (!currRoom) currRoom = [...socket.rooms][1] || null;
    if (!currRoom) return;
    if (!users[currRoom]) users[currRoom] = {};
    users[currRoom][socket.id] = data;
    socket.to(currRoom).emit("user-moved", { id: socket.id, ...data });
  });

  socket.on("get-all-users", () => {
    const activeRoom = currRoom || [...socket.rooms][1] || null;
    if (!activeRoom || !users[activeRoom]) {
      socket.emit("all-users", {});
      return;
    }
    const allUsers = { ...users[activeRoom] };
    delete allUsers[socket.id];
    socket.emit("all-users", allUsers);
  });

  socket.on("room-lock", (payload) => {
    if (!currRoom || !payload?.roomId || typeof payload.locked !== "boolean") return;
    if (!roomLocks[currRoom]) roomLocks[currRoom] = {};
    roomLocks[currRoom][payload.roomId] = payload.locked;
    socket.to(currRoom).emit("room-lock", payload);
  });

  socket.on("door-state", (payload) => {
    if (!currRoom || !payload?.doorId || typeof payload.open !== "boolean") return;
    socket.to(currRoom).emit("door-state", payload);
  });

  socket.on("chat-message", (msg) => {
    if (!currRoom || !msg?.text) return;
    socket.to(currRoom).emit("chat-message", msg);
  });

  socket.on("webrtc-offer", ({ to, offer, trackMeta }) => {
    if (!to || !offer) return;
    io.to(to).emit("webrtc-offer", { from: socket.id, offer, trackMeta });
  });

  socket.on("webrtc-answer", ({ to, answer, trackMeta }) => {
    if (!to || !answer) return;
    io.to(to).emit("webrtc-answer", { from: socket.id, answer, trackMeta });
  });

  socket.on("webrtc-ice", ({ to, candidate }) => {
    if (!to || !candidate) return;
    io.to(to).emit("webrtc-ice", { from: socket.id, candidate });
  });

  socket.on("tv-slide", (payload) => {
    if (!currRoom || !payload?.roomId) return;
    if (!activeTvState[currRoom]) activeTvState[currRoom] = {};
    const prev = activeTvState[currRoom][payload.roomId];

    if (prev && prev.presenterId !== socket.id) {
      io.to(prev.presenterId).emit("tv-taken-over", { roomId: payload.roomId });
    }

    if (payload.dataUrl) {
      activeTvState[currRoom][payload.roomId] = {
        kind: "slide",
        presenterId: socket.id,
        dataUrl: payload.dataUrl,
      };
      socket.to(currRoom).emit("tv-share", { roomId: payload.roomId, active: false });
      socket.to(currRoom).emit("tv-slide", {
        roomId: payload.roomId,
        presenterId: socket.id,
        dataUrl: payload.dataUrl,
      });
    } else if (prev && prev.presenterId === socket.id) {
      delete activeTvState[currRoom][payload.roomId];
      socket.to(currRoom).emit("tv-slide", { roomId: payload.roomId, dataUrl: null });
    }
  });

  socket.on("tv-share", (payload) => {
    if (!currRoom || !payload?.roomId) return;
    if (!activeTvState[currRoom]) activeTvState[currRoom] = {};
    const prev = activeTvState[currRoom][payload.roomId];

    if (payload.active) {
      if (prev && prev.presenterId !== socket.id) {
        io.to(prev.presenterId).emit("tv-taken-over", { roomId: payload.roomId });
      }
      activeTvState[currRoom][payload.roomId] = {
        kind: "stream",
        presenterId: socket.id,
        videoTrackId: payload.videoTrackId || null,
      };
      socket.to(currRoom).emit("tv-slide", { roomId: payload.roomId, dataUrl: null });
      socket.to(currRoom).emit("tv-share", {
        roomId: payload.roomId,
        presenterId: socket.id,
        videoTrackId: payload.videoTrackId || null,
        active: true,
      });
    } else if (prev && prev.presenterId === socket.id) {
      delete activeTvState[currRoom][payload.roomId];
      socket.to(currRoom).emit("tv-share", {
        roomId: payload.roomId,
        presenterId: socket.id,
        active: false,
      });
    }
  });

  socket.on("disconnect", () => {
    if (currRoom) {
      if (activeTvState[currRoom]) {
        for (const [tvRoomId, state] of Object.entries(activeTvState[currRoom])) {
          if (state.presenterId === socket.id) {
            delete activeTvState[currRoom][tvRoomId];
            if (state.kind === "stream") {
              socket.to(currRoom).emit("tv-share", {
                roomId: tvRoomId,
                presenterId: socket.id,
                active: false,
              });
            } else {
              socket.to(currRoom).emit("tv-slide", { roomId: tvRoomId, dataUrl: null });
            }
          }
        }
      }

      if (users[currRoom] && users[currRoom][socket.id]) {
        const data = users[currRoom][socket.id];
        socket.broadcast.to(currRoom).emit("user-disconnected", {
          socketId: socket.id,
          peerId: data?.peerId,
        });
        delete users[currRoom][socket.id];
      }
    }
    admins.delete(socket.id);
    if (currRoom && users[currRoom] && Object.keys(users[currRoom]).length === 0) {
      delete users[currRoom];
      delete roomLocks[currRoom];
      delete activeTvState[currRoom];
      // Keep permanent default lobby (`main-campus`) alive forever; clean up temporary rooms
      if (roomMeta[currRoom] && !roomMeta[currRoom].permanent) {
        delete roomMeta[currRoom];
        console.log("deleted room:", currRoom);
      }
    }
  });

  socket.on("end-for-all", () => {
    if (admins.has(socket.id) && currRoom) {
      socket.broadcast.to(currRoom).emit("admin-ended-call");
    }
  });
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Skill Bridge Socket.io server running on http://0.0.0.0:${port}`);
});
