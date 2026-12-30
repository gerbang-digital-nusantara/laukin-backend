import jwt from "jsonwebtoken";
import { NextFunction, Request, Response } from "express";

const JWT_SECRET = process.env.JWT_SECRET || "change-this-secret";

// Kang lauk memakai aplikasi ini tiap hari dari HP yang sama. Masa berlaku 7 hari
// membuat mereka terlempar ke layar login kira-kira seminggu sekali — terasa
// seperti "aplikasi mengeluarkan saya sendiri". 90 hari jauh lebih pas untuk pola
// pemakaian ini; bisa ditimpa lewat env JWT_EXPIRES_IN bila perlu diperketat.
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "90d";

export interface AuthUser {
  id: number;
  role: "admin" | "penjual";
  name: string;
}

export interface AuthedRequest extends Request {
  user?: AuthUser;
}

export function signToken(user: AuthUser) {
  return jwt.sign(user, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN as jwt.SignOptions["expiresIn"] });
}

export function requireAuth(...roles: Array<AuthUser["role"]>) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Missing token" });
    }
    try {
      const payload = jwt.verify(header.slice(7), JWT_SECRET) as AuthUser;
      if (roles.length && !roles.includes(payload.role)) {
        return res.status(403).json({ error: "Forbidden" });
      }
      req.user = payload;
      next();
    } catch {
      return res.status(401).json({ error: "Invalid token" });
    }
  };
}

export function verifyToken(token: string): AuthUser | null {
  try {
    return jwt.verify(token, JWT_SECRET) as AuthUser;
  } catch {
    return null;
  }
}
