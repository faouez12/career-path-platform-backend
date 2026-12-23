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
const admins = new Set();

const generateId = () => {
  const characters = "abcdefghijklmnopqrstuvwxyz0123456789";
  let randomCode = "";
  for (let i = 0; i < 6; i++) {
    randomCode += characters.charAt(Math.floor(Math.random() * characters.length));
  }
  return randomCode;
};

io.on("connection", (socket) => {
  let currRoom = null;

  socket.on("join", (room) => {
    // Always allow joining a named room (auto-create on first join so PC & phone match!)
    const targetRoom = typeof room === "string" && room.trim() ? room.trim() : generateId();
    if (currRoom && currRoom !== targetRoom) {
      socket.leave(currRoom);
    }
    currRoom = targetRoom;
    socket.join(currRoom);
    if (!users[currRoom]) {
      users[currRoom] = {};
      admins.add(socket.id);
      console.log(socket.id, "created room:", currRoom);
    } else {
      console.log(socket.id, "joined room:", currRoom);
    }

    socket.emit("joined-room", currRoom);

    // Send current door lock states to the joining client
    if (roomLocks[currRoom]) {
      for (const [subRoomId, locked] of Object.entries(roomLocks[currRoom])) {
        socket.emit("room-lock", { roomId: subRoomId, locked });
      }
    }
  });

  socket.on("user-model", (data) => {
    if (!currRoom) currRoom = [...socket.rooms][1] || null;
    if (!currRoom) return;
    if (!users[currRoom]) users[currRoom] = {};
    users[currRoom][socket.id] = data;
    // Immediately push movement updates to peers for smooth 60 FPS interpolation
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

  // WebRTC signaling relay (for live voice / camera / screen share between peers)
  socket.on("webrtc-offer", ({ to, offer }) => {
    if (!to || !offer) return;
    io.to(to).emit("webrtc-offer", { from: socket.id, offer });
  });

  socket.on("webrtc-answer", ({ to, answer }) => {
    if (!to || !answer) return;
    io.to(to).emit("webrtc-answer", { from: socket.id, answer });
  });

  socket.on("webrtc-ice", ({ to, candidate }) => {
    if (!to || !candidate) return;
    io.to(to).emit("webrtc-ice", { from: socket.id, candidate });
  });

  // Mobile-friendly TV slide / photo presenter broadcast
  socket.on("tv-slide", (payload) => {
    if (!currRoom || !payload?.roomId) return;
    socket.to(currRoom).emit("tv-slide", payload);
  });

  // Live PC screen share metadata so peers know which room TV & trackId to render
  socket.on("tv-share", (payload) => {
    if (!currRoom || !payload?.roomId) return;
    socket.to(currRoom).emit("tv-share", { ...payload, presenterId: socket.id });
  });

  socket.on("disconnect", () => {
    if (currRoom && users[currRoom] && users[currRoom][socket.id]) {
      const data = users[currRoom][socket.id];
      socket.broadcast.to(currRoom).emit("user-disconnected", {
        socketId: socket.id,
        peerId: data?.peerId,
      });
      delete users[currRoom][socket.id];
    }
    admins.delete(socket.id);
    if (currRoom && users[currRoom] && Object.keys(users[currRoom]).length === 0) {
      delete users[currRoom];
      delete roomLocks[currRoom];
      console.log("deleted room:", currRoom);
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
