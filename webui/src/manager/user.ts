import { AppDataContext } from "@_data/index"
import { useContext, useMemo } from "react"

const UseUserManager = () => {

    const { state: appState } = useContext(AppDataContext)
    
    const isAdmin = useMemo<boolean>(() => {
        if (!appState.user) { return false }
        return ["admin", "system"].includes(appState.user.role ?? "")
    }, [appState.user])

    const isSystem = useMemo<boolean>(() => {
        if (!appState.user) { return false }
        return ["system"].includes(appState.user.role ?? "")
    }, [appState.user])

    const value = useMemo(() => ({
        isAdmin,
        isSystem,
    }), [
        isAdmin,
        isSystem,
    ])

    return value
}

export default UseUserManager