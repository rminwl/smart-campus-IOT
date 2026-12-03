"""JWT 로그인 · 인가. 토큰 없음/위조 → 401, 역할 부족 → 403."""
import hmac
import time

import jwt
from fastapi import Depends, HTTPException, Request

import config

ALG = "HS256"


def authenticate(username: str, password: str) -> str | None:
    """맞으면 역할(role), 틀리면 None."""
    acc = config.ACCOUNTS.get(username)
    if acc is None:
        hmac.compare_digest(password.encode(), b"x" * 16)      # 계정 유무에 따른 시간 차 줄이기
        return None
    pw, role = acc
    return role if hmac.compare_digest(password.encode(), pw.encode()) else None


def issue(username: str, role: str) -> str:
    now = int(time.time())
    return jwt.encode({"sub": username, "role": role, "iat": now, "exp": now + config.JWT_TTL_S},
                      config.JWT_SECRET, algorithm=ALG)


def verify(token: str | None) -> dict:
    if not token:
        raise HTTPException(401, "토큰이 없습니다", headers={"WWW-Authenticate": "Bearer"})
    try:
        claims = jwt.decode(token, config.JWT_SECRET, algorithms=[ALG], options={"require": ["exp", "sub"]})
    except jwt.PyJWTError:
        raise HTTPException(401, "잘못된 토큰입니다", headers={"WWW-Authenticate": "Bearer"}) from None
    if claims.get("role") not in ("viewer", "manager"):
        raise HTTPException(401, "잘못된 토큰입니다", headers={"WWW-Authenticate": "Bearer"})
    return claims


def current_user(request: Request) -> dict:
    """Authorization: Bearer <token> 헤더 인증 (REST 전용)."""
    h = request.headers.get("authorization", "")
    scheme, _, token = h.partition(" ")
    return verify(token.strip() if scheme.lower() == "bearer" else None)


def require_manager(user: dict = Depends(current_user)) -> dict:
    if user["role"] != "manager":
        raise HTTPException(403, "manager 권한이 필요합니다")
    return user
