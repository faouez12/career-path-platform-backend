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
// Single source of truth per room TV: activeTvState[campusId][tvRoomId] =
//   { kind: "stream", presenterId, videoTrackId } | { kind: "slide", presenterId, dataUrl }
const activeTvState = {};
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

    // Replay current door lock states to the joining client
    if (roomLocks[currRoom]) {
      for (const [subRoomId, locked] of Object.entries(roomLocks[currRoom])) {
        socket.emit("room-lock", { roomId: subRoomId, locked });
      }
    }

    // Replay active TV states (live PC screen shares & phone slides) to late joiners!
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

  // WebRTC signaling relay (forwards trackMeta so receivers classify cam vs. screen deterministically!)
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

  // Single presenter per TV: newest slide replaces any previous slide or PC stream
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
      // Tell everyone (including clearing any active PC screen share on this TV)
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

  // Single presenter per TV: newest PC screen share replaces any previous stream or phone slide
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
      // Clear any previous slide on this TV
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
      // Clear any room TV this user was presenting on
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
