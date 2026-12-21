// Table columns that may be exposed (the API defines private columns separately)
import type { UserRole } from "./auth"

export interface UserRow {
    id?: number
    uid?: string
    created_at?: string
    created_user_uid?: string
    name?: string
    display_name?: string
    email?: string
    provider?: string
    subject?: string
    pg_role?: string
    role?: UserRole
}

export interface UserLiveRow {
    id?: number
    uid?: string
    created_at?: string
    updated_at?: string
    updated_user_uid?: string
    name?: string
    display_name?: string
    email?: string
    provider?: string
    subject?: string
    pg_role?: string
    role?: UserRole
}

export interface UserApiKeyRow {
    id?: number
    uid?: string
    user_uid?: string
    created_at?: string
    created_user_uid?: string
    key_hash: string
    expires_at?: string
}

export interface UserApiKeyLiveRow {
    id?: number
    uid?: string
    user_uid: string
    created_at?: string
    updated_at?: string
    created_user_uid?: string
    key_hash: string
    expires_at?: string
    last_used_at?: string
    used_count?: number
}
