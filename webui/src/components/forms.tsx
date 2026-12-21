import * as Icon from "@_resources/icons"
import {
    FormControl,
    FormHelperText,
    IconButton,
    InputAdornment,
    InputLabel,
    OutlinedInput,
    type OutlinedInputProps,
} from "@mui/material";
import { useId, useState, type ReactNode } from "react";


type Props = OutlinedInputProps & {
    startAdornment?: ReactNode | string
    label?: string
    helperText?: string
}

export const PasswordInput = (props: Props) => {

    const {startAdornment, label, helperText, ...inputProps} = props
    const id = useId()
    const [showPassword, setShowPassword] = useState(false)

    return (
        <FormControl variant="outlined" error={inputProps.error} fullWidth={inputProps.fullWidth} size={inputProps.size}>
            <InputLabel htmlFor={id}>{label}</InputLabel>
            <OutlinedInput
                id={id}
                label={label}
                startAdornment={startAdornment}
                {...inputProps}
                endAdornment={
                    <InputAdornment position="end">
                        <IconButton onClick={() => setShowPassword(prev => !prev)}>
                            {showPassword ? <Icon.Hidden /> : <Icon.Show />}
                        </IconButton>
                    </InputAdornment>
                }
                type={showPassword ? "text": "password"}
            />
            {helperText && (<FormHelperText>{helperText}</FormHelperText>)}
        </FormControl>
    )

}