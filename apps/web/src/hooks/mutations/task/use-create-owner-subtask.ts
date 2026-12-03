import { useMutation, useQueryClient } from "@tanstack/react-query";
import createOwnerSubtask, {
  type CreateOwnerSubtaskInput,
} from "@/fetchers/task/create-owner-subtask";

export default function useCreateOwnerSubtask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateOwnerSubtaskInput) => createOwnerSubtask(input),
    onSuccess: (_data, input) => {
      void queryClient.invalidateQueries({ queryKey: ["task", input.parentTaskId] });
      void queryClient.invalidateQueries({ queryKey: ["task-relations"] });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["activities", input.parentTaskId] });
    },
    onError: (_error, input) => {
      // A stale CAS or a lost response requires a fresh relation/card view
      // before the user decides what to do; retry still carries its original
      // clientActionKey in the form state.
      void queryClient.invalidateQueries({ queryKey: ["task", input.parentTaskId] });
      void queryClient.invalidateQueries({ queryKey: ["task-relations"] });
    },
  });
}
