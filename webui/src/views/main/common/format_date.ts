import { useLocaleKey } from "@_src/locales/helper"

/** Formats a date and time in the display language (unreadable or missing values give "-"). Used by the Info and History tabs */
export const useFormatDate = () => {
    const localeKey = useLocaleKey()
    return (value: string | null | undefined) => {
        if (!value) return "-"
        const d = new Date(value)
        return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString(localeKey.replace("_", "-"))
    }
}
