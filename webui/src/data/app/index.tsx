import { useCallback, useMemo, useReducer, type PropsWithChildren } from "react"
import reducer, { STORAGE_KEY, STORAGE_PATTERN } from "./reducer"
import initialState from "./state"
import _ from "ansuko"
import type { User, UpdateUser } from "@_src/models/user.types"
import type { Env } from "@_src/models/env.types"
import { AppDataContext } from ".."
import { ForgetAiSecretCache } from "@_manager/ai_user_key"
import type AppDataState from "./state"

/** The app state and its setters, provided through AppDataContext. */
export interface AppDataActions {
    state: typeof AppDataState
    setUser: (value: User | null) => void
    setEnv: (value: Env | null) => void
    setSkipTutorial: (value: boolean) => void
    updateUser: (value: UpdateUser) => void
}

/** Holds the app-wide state (user, env, tutorial skip) in a reducer and persists the non-user part to localStorage. */
export const AppDataProvider = ({ children }: PropsWithChildren) => {
    const [state, dispatch] = useReducer(reducer, initialState, state => {
        const savedData = localStorage.getItem(STORAGE_KEY)

        if (!savedData) {
            const regex = new RegExp(STORAGE_PATTERN)
            const keys = []
            for (let i = 0; i < localStorage.length; i++) {
                if (localStorage.key(i)?.match(regex)) {
                    keys.push(localStorage.key(i))
                }
            }
            keys.forEach(k => k && localStorage.removeItem(k))
            return state
        }

        return {
            ...state,
            ...(_.parseJSON(savedData))
        }
    })

    const setUser = useCallback((value: User | null) => {
        // On sign-out or session expiry (by any path), drop the user's AI key decryption key from the tab's memory,
        // so a password sign-in without a reload does not keep using a deleted key or old ciphertext.
        if (!value) { ForgetAiSecretCache() }
        dispatch({ type: "SetUser", value })
    }, [])
    const setEnv = useCallback((value: Env | null) => dispatch({ type: "SetEnv", value }), [])
    const setSkipTutorial = useCallback((value: boolean) => dispatch({ type: "SetSkipTutorial", value }), [])
    const updateUser = useCallback((value: UpdateUser) => dispatch({ type: "UpdateUser", value }), [])
    

    const value = useMemo(() => ({
        state,
        setUser,
        setEnv,
        setSkipTutorial,
        updateUser,
    }), [
        state,
        setUser,
        setEnv,
        setSkipTutorial,
        updateUser,
    ])
    
    return <AppDataContext value={value}>{children}</AppDataContext>
}

